# T007 Transport gate status

**Status: PASS.** The live scenarios below and local capacity boundary assertions satisfy the T007 transport validation.

## Live evidence

- 2026-11-28, original two-role Google Sheets API run: both roles reported PASS after 100 concurrent rounds. Each verified 200 unique operations, with identical replay SHA-256 `65edb9d9c5b3bfca07e011f30946868d264bb84c046666af9414d4b59a0c6266`.
- 2026-11-28, **Run remaining T007 tests** on a fresh disposable Google spreadsheet: PASS for six batch cases, three batches with an abort before dispatch and three with an abort after successful HTTP headers while discarding the acknowledgement body. Each case verified the dependency guard, causal closure and immutable-ID retry against live journal read-back.
- Same run: PASS for concurrent physical-row admission. Two independently fetched snapshots each showed 24,999 rows. A projected two-row batch was rejected. Two concurrent one-row appends succeeded and both were verified at 25,001 rows. Further append and retry admission were rejected. Both requests ran from one authorized browser session.

- 2026-11-28, live **connection drop before browser response headers**: PASS for all three batches of a parent/child chain. Launch the disposable harness with `GOOGLE_SYNC_TEST_DROP_RELAY=1`, authorize role A on a fresh sheet, and select **Run remaining T007 tests**. The session-protected loopback relay sent each append to the Google Sheets API. After Google accepted it, the relay closed the browser socket without writing a status or headers. The browser received a network error and read the journal directly from Google before advancing. Same-ID retry and causal closure passed for each batch. The relay used the token only in request memory and did not save or log it.

The live concurrent capacity case exercised the physical-row threshold. Local assertions cover exact and over-limit admission at the distinct-operation, UTF-8 body-byte and physical-row thresholds. The relay drops the client-facing connection after upstream acceptance, exercising the committed-but-unacknowledged outcome.

Local harness smoke passed for script syntax, origin and session checks, same-account join and two-role coordination. No GistHub application database or production spreadsheet was accessed.
