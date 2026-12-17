# app/bank/local/

Connections for `../dev-up.sh --bank <name>` on the laptop. Everything here
but this file is git-ignored: the files hold real account numbers.

One connection per file, `<name>.json`, the same shape as a connection in
`config.json` (see `../config.example.json`), for example:

    {"id":"storebrand","implementation":"storebrand","accounts":[{"number":"…","name":"…","subject":"privat"}]}

`implementation: explore` files belong in `../explore/` (`--explore`).
