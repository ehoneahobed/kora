---
"@korajs/cli": minor
---

`kora deploy status` on Kora Cloud shows the running version and where its code came from, a newer deployment when there is one, the connected repository and branch, and whether a push deploys. `--json` prints the same as one object, with a documented shape. It also works in a folder that is linked to a project but never deployed from.

New: `kora cloud repo connect` opens the console page that connects or changes the repository, `kora cloud repo disconnect` disconnects it, and `kora cloud repo auto-deploy on|off` turns deploying on push on or off.

Fixed: `kora login --no-browser` opened the browser anyway, and a cancelled deployment showed as pending.
