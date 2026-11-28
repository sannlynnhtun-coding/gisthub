# T007 Transport gate status

## Live evidence

- 2026-11-28, original two-role Google Sheets API run: both roles reported PASS after 100 concurrent rounds. Each verified 200 unique operations, with identical replay SHA-256 `65edb9d9c5b3bfca07e011f30946868d264bb84c046666af9414d4b59a0c6266`.
- 2026-11-28, **Run remaining T007 tests** on a fresh disposable Google spreadsheet: PASS for six batch cases, three batches with an abort before dispatch and three with an abort after successful HTTP headers while discarding the acknowledgement body. Each case verified the dependency guard, causal closure and immutable-ID retry against live journal read-back.
- Same run: PASS for concurrent physical-row admission. Two independently fetched snapshots each showed 24,999 rows. A projected two-row batch was rejected. Two concurrent one-row appends succeeded and both were verified at 25,001 rows. Further append and retry admission were rejected. Both requests ran from one authorized browser session.

The batch run covers the two deterministic client abort points above. A disconnect while the request is in flight before any response headers arrive was not reproduced against Google. The live concurrent capacity case exercised the physical-row threshold. Run the additional coverage required by the protocol contract before marking the complete T007 gate passed or starting T009.

Local harness smoke passed for script syntax, origin and session checks, same-account join and two-role coordination. No GistHub application database or production spreadsheet was accessed.
