#!/usr/bin/env python3
"""Run Rio WRF on the Mac or upload an already exported GRIB to Wind Validation."""

import argparse
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid


HOST = "wind-validation.jellelourens.nl"
UPLOAD_PATH = "/api/forecasts/push-grib"
KEYCHAIN_SERVICE = "wind-validation-ingest"
DEFAULT_WORKDIR = Path.home() / "WRF-Rio"
MAX_BYTES = 64 * 1024 * 1024
RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}


def ingest_token():
    token = os.environ.get("INGEST_TOKEN", "").strip()
    if not token and Path("/usr/bin/security").is_file():
        keychain = subprocess.run(
            ["/usr/bin/security", "find-generic-password", "-a", getpass.getuser(),
             "-s", KEYCHAIN_SERVICE, "-w"],
            capture_output=True, text=True, check=False,
        )
        if keychain.returncode == 0:
            token = keychain.stdout.strip()
    if not token and sys.stdin.isatty():
        token = getpass.getpass("Wind Validation ingesttoken: ").strip()
    if not token:
        raise ValueError("Geen ingesttoken beschikbaar. Gebruik de macOS-sleutelhanger of INGEST_TOKEN.")
    return token


def completed_grib(summary):
    report = json.loads(summary.read_text())
    if report.get("status") != "completed" or not report.get("grib"):
        raise ValueError(f"Deze WRF-run is nog niet volledig geëxporteerd ({summary}).")
    return Path(report["grib"])


def run_wrf(workdir, runs_dir, runner_args):
    python = workdir / "env/bin/python"
    runner = workdir / "rio_ifs_025/rio_wrf.py"
    if not (python.is_file() and runner.is_file()):
        raise ValueError(f"WRF-runner of Python ontbreekt in {workdir}.")
    previous = set(runs_dir.glob("*/run_summary.json"))
    # Keep the upload credential out of the forecast subprocess and its tools.
    env = os.environ.copy()
    env.pop("INGEST_TOKEN", None)
    subprocess.run(
        [str(python), "-B", str(runner), "run", "--workdir", str(workdir),
         "--runs-dir", str(runs_dir), *runner_args],
        cwd=workdir, env=env, check=True,
    )
    new_summaries = set(runs_dir.glob("*/run_summary.json")) - previous
    if len(new_summaries) != 1:
        raise ValueError(f"Verwachtte één nieuwe afgeronde run in {runs_dir}, vond {len(new_summaries)}.")
    return completed_grib(new_summaries.pop())


def upload_grib(path, token):
    if path.suffix.lower() not in {".grib", ".grb", ".grib2", ".grb2"}:
        raise ValueError(f"Kies een GRIB-bestand: {path}")
    with path.open("rb") as stream:
        grib = stream.read(MAX_BYTES + 1)
    if not grib or len(grib) > MAX_BYTES:
        raise ValueError("Het GRIB-bestand moet tussen 1 byte en 64 MiB groot zijn.")
    expected_id = hashlib.sha256(grib).hexdigest()
    boundary = uuid.uuid4().hex
    filename = json.dumps(path.name, ensure_ascii=False)
    body = (
        f"--{boundary}\r\n"
        f"Content-Disposition: form-data; name=\"file\"; filename={filename}\r\n"
        "Content-Type: application/octet-stream\r\n\r\n"
    ).encode("utf-8") + grib + f"\r\n--{boundary}--\r\n".encode("ascii")
    headers = {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "X-Ingest-Token": token,
    }

    for attempt in range(3):
        connection = http.client.HTTPSConnection(HOST, timeout=60)
        try:
            connection.request("POST", UPLOAD_PATH, body=body, headers=headers)
            response = connection.getresponse()
            status = response.status
            raw = response.read()
        except (OSError, http.client.HTTPException) as error:
            if attempt == 2:
                raise ValueError(f"Geen antwoord van Wind Validation ({error}).") from error
        else:
            try:
                receipt = json.loads(raw)
            except ValueError:
                receipt = {}
            if not isinstance(receipt, dict):
                receipt = {}
            if 200 <= status < 300:
                if receipt.get("run_id") != expected_id or receipt.get("size_bytes") != len(grib):
                    raise ValueError("De ontvangstbevestiging komt niet overeen met het verzonden GRIB-bestand.")
                return receipt
            if status not in RETRYABLE_STATUS or attempt == 2:
                raise ValueError(f"Upload geweigerd (HTTP {status}). {receipt.get('detail') or ''}".rstrip())
        finally:
            connection.close()
        time.sleep(2 ** (attempt + 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    run = actions.add_parser("run", help="run WRF, then upload its validated 1 km GRIB", allow_abbrev=False)
    run.add_argument("--workdir", type=Path, default=DEFAULT_WORKDIR)
    run.add_argument("--runs-dir", type=Path)
    upload = actions.add_parser("upload", help="upload the last completed run or a given GRIB", allow_abbrev=False)
    upload.add_argument("grib", nargs="?", type=Path)
    upload.add_argument("--workdir", type=Path, default=DEFAULT_WORKDIR)
    args, runner_args = parser.parse_known_args()
    if args.action == "upload" and runner_args:
        parser.error(f"unexpected arguments: {' '.join(runner_args)}")
    workdir = args.workdir.expanduser().resolve()

    try:
        if args.action == "run":
            runs_dir = (workdir / (args.runs_dir or Path("runs")).expanduser()).resolve()
            token = ingest_token()
            grib = run_wrf(workdir, runs_dir, runner_args)
        else:
            grib = args.grib.expanduser() if args.grib else completed_grib(workdir / "status.json")
            token = ingest_token()
    except subprocess.CalledProcessError as error:
        parser.exit(error.returncode, f"WRF stopte met code {error.returncode}.\n")
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")

    print(f"Upload naar Wind Validation: {grib}", flush=True)
    try:
        receipt = upload_grib(grib, token)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\nProbeer opnieuw met 'upload' en dit GRIB-pad.\n")
    print(f"Opgeslagen: {receipt['filename']} · run {receipt['run_time_utc']} · "
          f"geldig t/m {receipt['last_valid_time_utc']} · {len(receipt['valid_times_utc'])} tijdstappen")


if __name__ == "__main__":
    main()
