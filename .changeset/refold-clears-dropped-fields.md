---
'@korajs/store': patch
---

Undoing a refused write now empties a field that only that write had set. Before, the device kept the refused value in that column, so the record no longer matched what the server held, and writing the same value again was not seen as a change and never reached the server.
