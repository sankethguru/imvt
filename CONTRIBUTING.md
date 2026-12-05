# Contributing to IMVT

Thanks for helping. IMVT is a planning-level tool, so changes should keep the
engine's assumptions written down and testable.

## Setting up

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
```

Node 18 or newer is needed for the frontend tests. Docker is optional.

## Running the tests

```sh
bash scripts/run-tests.sh              # ruff, pytest, node --test web-tests/
bash scripts/run-tests.sh --docker     # also build the image and check /api/health
bash scripts/run-tests.sh --install    # also run install.sh into a temp prefix
```

The script exits non-zero if any step fails. Tests never touch the network: mock `httpx`
or use the fixtures in `tests/fixtures/`. SUMO tests are skipped when `sumo` is not installed.

## Pre-push hook

```sh
bash scripts/install-hooks.sh
```

This installs `.git/hooks/pre-push`, which runs the test gate before every push. Bypass it once
with `git push --no-verify`, but expect CI to run the same checks.

## Code style

- Python: `ruff check .` must pass. The configuration is in `pyproject.toml`
  (line length 120, rule sets E, F, W, I, B, UP).
- Shell scripts: keep them `shellcheck`-clean and start them with `set -euo pipefail`
  (or `set -uo pipefail` where the script collects failures).
- Frontend: vanilla ES modules, no build step. Keep DOM-free logic in `imvt/web/js/logic.js`
  so `web-tests/` can cover it.
- Data contract: `imvt/models.py` is the single source of truth. Changing a field name means
  updating `SPEC.md` in the same pull request.
- Modelling changes must update `docs/methodology.md` and come with a test that pins the new
  behaviour.

## Pull request flow

1. Open an issue first for anything larger than a bug fix, so the design can be agreed.
2. Branch from `main`. Keep each pull request to one logical change.
3. Make sure `bash scripts/run-tests.sh` passes locally.
4. Describe what changed and why, and note any modelling assumption you added or changed.
5. A maintainer reviews. CI must be green before merge.

## Licence

By contributing you agree that your contributions are licensed under the MIT licence in
[LICENSE](LICENSE).
