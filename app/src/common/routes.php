<?php

// The API route table: the one place that says which endpoint file answers
// which path, and how it is offered as an MCP tool. The HTTP router (index.php)
// and MCP both run on it.
//
// Rule: any action in the app/frontend is backed by an API, and any API is
// accessible as MCP. So every entry has either `tool`, or `mcp => false` with
// a `reason`. tests/routes-test.php (check.sh) fails otherwise, and for an
// endpoint file in src/api/ that is not listed.
//
// Entry: method, file (in src/api/), `path` or `pattern` + `vars` (names of
// the pattern's capture groups, handed to the endpoint as variables).
// tool: name, title, description, inputSchema, annotations, argsIn (where the
// endpoint reads its input: 'query' = $_GET, 'body' = readJsonBody(), 'none'),
// pathArgs (optional: tool argument => path variable), unlock (optional: an
// unlock id from unlockRegistry(); MCP calls and OAuth devices are then
// refused while it is locked, see unlockGuard() in unlocks.php).
// No dependencies: this file loads on its own (unit test).

function apiRoutes(): array {
    $noInput = array('type' => 'object', 'properties' => new stdClass());
    $saveNote = ' Send the full file and the sha from the matching get as baseSha. Change as few lines as possible (merges work per line). On a conflict, re-read and redo the change.';
    $readOnly = array('readOnlyHint' => true);
    $saves = array('destructiveHint' => true);
    // Bank tools talk to the banks (open world). A job can log out, so it counts as destructive.
    $bankRead = array('readOnlyHint' => true, 'openWorldHint' => true);
    $bankChange = array('readOnlyHint' => false, 'destructiveHint' => true, 'openWorldHint' => true);
    // The fields of a manual invoice (bank_manual_invoice_create / _edit).
    $manualInvoiceProps = array(
        'sender' => array(
            'type' => 'object', 'description' => 'Who sent the invoice.',
            'properties' => array(
                'name' => array('type' => 'string', 'description' => 'Sender name (max 120 characters).'),
                'orgNo' => array('type' => array('string', 'null'), 'description' => 'Optional org no, 9 digits.'),
            ),
            'required' => array('name'),
        ),
        'creditAccount' => array('type' => 'string', 'description' => 'Account to pay to: 11 digits (dots or spaces allowed), checked by its check digit.'),
        'kid' => array('type' => array('string', 'null'), 'description' => 'KID, 2-25 digits, checked by its check digit. Give a KID or a message, not both.'),
        'message' => array('type' => array('string', 'null'), 'description' => 'Message to the receiver (max 140 characters, one line) when the invoice has no KID.'),
        'amount' => array('type' => array('number', 'string'), 'description' => 'Amount in NOK above 0, at most two decimals (a number, or a text like "1 234,50").'),
        'dueDate' => array('type' => 'string', 'description' => 'Due date, YYYY-MM-DD (the payment date; today when it is due or overdue).'),
        'subject' => array('type' => 'string', 'enum' => array('privat', 'firma', 'firma2'), 'description' => 'Accounting subject: decides where it is filed and which account pays it.'),
        'document' => array(
            'type' => 'object', 'description' => 'The invoice document (a PDF, or a photo / scan as JPEG or PNG), at most 20 MB. Optional: leave it out when there is none (e.g. an account transfer): saved as "No document" and still payable.',
            'properties' => array(
                'filename' => array('type' => 'string', 'description' => 'Its file name (not used for the type).'),
                'contentType' => array('type' => 'string', 'enum' => array('application/pdf', 'image/jpeg', 'image/png'), 'description' => 'Must match the file\'s bytes.'),
                'base64' => array('type' => 'string', 'description' => 'The file, base64-encoded.'),
            ),
            'required' => array('filename', 'contentType', 'base64'),
        ),
        'removeDocument' => array('type' => 'boolean', 'description' => 'Edit only: true removes the saved document (the invoice then has "No document"). Not together with document.'),
        'saveAnyway' => array('type' => 'boolean', 'description' => 'true: save even though an invoice with the same account, amount and KID or message is already filed (only after the user said so).'),
    );
    $mcpPaySchema = array(
        'type' => 'object',
        'properties' => array(
            'invoices' => array('type' => 'array', 'items' => array('type' => 'string'), 'minItems' => 1, 'maxItems' => 20,
                'description' => 'eInvoiceIds from bank_efakturas (all payable, one paying bank).'),
        ),
        'required' => array('invoices'),
    );
    return array(
        array(
            'method' => 'POST', 'path' => '/api/authenticate', 'file' => 'authenticate.php',
            'mcp' => false, 'reason' => 'Login step, not an action. OAuth replaces it for MCP clients.',
        ),
        array(
            'method' => 'GET', 'path' => '/api/todo', 'file' => 'todo-get.php',
            'tool' => array(
                'name' => 'todo_get', 'title' => 'Read TODO.md',
                'description' => 'Latest TODO.md and the commit sha it was read at. With sha: TODO.md as it was at that commit.',
                'inputSchema' => array('type' => 'object', 'properties' => array(
                    'sha' => array('type' => 'string', 'description' => 'Optional commit sha to read TODO.md at.'),
                )),
                'annotations' => $readOnly, 'argsIn' => 'query',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/todo/save', 'file' => 'todo-save.php',
            'tool' => array(
                'name' => 'todo_save', 'title' => 'Save TODO.md',
                'description' => 'Save an edited TODO.md; it is committed and pushed.' . str_replace('the matching get', 'todo_get', $saveNote),
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'baseSha' => array('type' => 'string', 'description' => 'The sha from todo_get that the edit started from.'),
                        'content' => array('type' => 'string', 'description' => 'The full edited TODO.md.'),
                        'message' => array('type' => 'string', 'description' => 'Commit message.'),
                    ),
                    'required' => array('baseSha', 'content', 'message'),
                ),
                'annotations' => $saves, 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/todo/archive', 'file' => 'todo-archive.php',
            'tool' => array(
                'name' => 'todo_archive', 'title' => 'Archive finished TODO items',
                'description' => 'Move finished top-level TODO.md items ("- [x]" done or "- [-]" dropped, at no indent, with their sub-items) to archive/YYYY-MM.md, by the month each was checked off, then "## " headings left with nothing under them (rules: archive/README.md). apply false: preview only, returns the items and their target files, and the empty headings. apply true: archives what is finished at that moment in one commit, pushed; nothing finished and no empty heading is a no-op (committed false). Preview first and confirm with the user before applying.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'apply' => array('type' => 'boolean', 'description' => 'false = preview, true = archive.'),
                    ),
                    'required' => array('apply'),
                ),
                'annotations' => $saves, 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/todo/items', 'file' => 'todo-items.php',
            'tool' => array(
                'name' => 'todo_items', 'title' => 'Open TODO items',
                'description' => 'Prefer this to reading a TODO file: the open items of a TODO list exactly as the app\'s list shows them with Hide done on and Later off (same code: todo-model.js), as {id, line, text, section, parent?, due?, dueState?, notBefore?, snoozed?}. Done ("[x]") and dropped ("[-]") items are left out with their sub-items. "(not before YYYY-MM-DD[ HH:MM])" still ahead hides an item and its sub-items (Oslo time; later = the app\'s "Later (N)" count); include_snoozed shows them, marked snoozed. "(due YYYY-MM-DD[ HH:MM])" gives due + dueState: overdue, today or later (the app\'s red / orange label). A leading "(dd.mm.yyyy)" is a done-date and stays in text; text is without the date groups. sha: send it as baseSha to todo_item_update.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'list' => array('type' => 'string', 'enum' => array('main', 'work'), 'description' => 'main = TODO.md, work = work/TODO.md (the app\'s #/todo/work). Default main.'),
                        'include_snoozed' => array('type' => 'boolean', 'description' => 'Also items whose not-before is still ahead (marked snoozed). Default false.'),
                        'section' => array('type' => 'string', 'description' => 'Only items under a heading containing this text (case-insensitive).'),
                    ),
                ),
                'annotations' => $readOnly, 'argsIn' => 'query',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/todo/item', 'file' => 'todo-item-update.php',
            'tool' => array(
                'name' => 'todo_item_update', 'title' => 'Change one TODO item',
                'description' => 'Tick, drop, reopen, snooze or set due on one item from todo_items, as the app\'s buttons do (same code), without sending the whole file; committed and pushed with the app\'s message (e.g. "Check: <text>"). Only the marker or the leading date groups of that line change. Same merge and conflict rules as todo_save: send the sha from todo_items as baseSha; on a 409 re-read and retry.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'list' => array('type' => 'string', 'enum' => array('main', 'work'), 'description' => 'Default main.'),
                        'id' => array('type' => 'string', 'description' => 'Item id from todo_items.'),
                        'baseSha' => array('type' => 'string', 'description' => 'The sha from todo_items.'),
                        'action' => array(
                            'type' => 'string', 'enum' => array('check', 'uncheck', 'drop', 'reopen', 'snooze', 'unsnooze', 'due', 'undue'),
                            'description' => 'check = done "[x]", drop = "[-]" (declined: nothing more will be done), uncheck/reopen = open again, snooze/unsnooze = set/remove "(not before ...)", due/undue = set/remove "(due ...)".',
                        ),
                        'until' => array('type' => 'string', 'description' => 'For snooze and due: "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" (Oslo time).'),
                    ),
                    'required' => array('id', 'baseSha', 'action'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false), 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/files', 'file' => 'files-list.php',
            'tool' => array(
                'name' => 'files_list', 'title' => 'List .md files',
                'description' => 'Paths of the tracked .md files in the repo.',
                'inputSchema' => $noInput, 'annotations' => $readOnly, 'argsIn' => 'none',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/file', 'file' => 'file-get.php',
            'tool' => array(
                'name' => 'file_get', 'title' => 'Read a .md file',
                'description' => 'Latest content of a tracked .md file and the commit sha it was read at. Paths come from files_list.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('path' => array('type' => 'string', 'description' => 'Repo path of the file.')),
                    'required' => array('path'),
                ),
                'annotations' => $readOnly, 'argsIn' => 'query',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/file/save', 'file' => 'file-save.php',
            'tool' => array(
                'name' => 'file_save', 'title' => 'Save a .md file',
                'description' => 'Save an edited tracked .md file; it is committed and pushed. Cannot create files (use file_create).' . str_replace('the matching get', 'file_get', $saveNote),
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'path' => array('type' => 'string', 'description' => 'Repo path of the file.'),
                        'baseSha' => array('type' => 'string', 'description' => 'The sha from file_get that the edit started from.'),
                        'content' => array('type' => 'string', 'description' => 'The full edited file.'),
                        'message' => array('type' => 'string', 'description' => 'Commit message. Empty: "Update <path>".'),
                    ),
                    'required' => array('path', 'baseSha', 'content', 'message'),
                ),
                'annotations' => $saves, 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/file/create', 'file' => 'file-create.php',
            'tool' => array(
                'name' => 'file_create', 'title' => 'Create a .md file',
                'description' => 'Create a new .md file; it is committed and pushed. Fails (409) if the path is taken, unless it already has exactly this content. Edit it afterwards with file_get + file_save.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'path' => array('type' => 'string', 'description' => 'Repo path of the new file, ending in .md, e.g. "machinery/mower.md". Folders are created as needed.'),
                        'content' => array('type' => 'string', 'description' => 'The content of the new file.'),
                        'message' => array('type' => 'string', 'description' => 'Commit message. Empty: "Create <path>".'),
                    ),
                    'required' => array('path', 'content', 'message'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false), 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/file/delete', 'file' => 'file-delete.php',
            'tool' => array(
                'name' => 'file_delete', 'title' => 'Delete a .md file',
                'description' => 'Delete a tracked .md file; the deletion is committed and pushed. Read it with file_get first and send that sha as baseSha: if the file changed since, it fails (409). TODO.md cannot be deleted. Deleting an already deleted file is a no-op (committed false). Confirm with the user before deleting.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'path' => array('type' => 'string', 'description' => 'Repo path of the file.'),
                        'baseSha' => array('type' => 'string', 'description' => 'The sha from file_get.'),
                        'message' => array('type' => 'string', 'description' => 'Commit message. Empty: "Delete <path>".'),
                    ),
                    'required' => array('path', 'baseSha', 'message'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => true), 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/status', 'file' => 'status-get.php',
            'tool' => array(
                'name' => 'status_get', 'title' => 'Service status overview',
                'description' => 'Status level of every monitored service.',
                'inputSchema' => $noInput, 'annotations' => $readOnly, 'argsIn' => 'none',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/unlocks', 'file' => 'unlocks-get.php',
            'tool' => array(
                'name' => 'unlocks_get', 'title' => 'MCP unlocks',
                'description' => 'State of the unlocks (e.g. Bank over MCP): whether each is unlocked, until when and by whom. Unlocking is done only in the Personal Dashboard app.',
                'inputSchema' => $noInput, 'annotations' => $readOnly, 'argsIn' => 'none',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/unlock', 'file' => 'unlock.php',
            'mcp' => false, 'reason' => 'Unlocking happens only in the Personal Dashboard app, never over MCP.',
        ),
        array(
            'method' => 'POST', 'path' => '/api/lock', 'file' => 'lock.php',
            'mcp' => false, 'reason' => 'Locking happens only in the Personal Dashboard app.',
        ),
        // Device admin (#/devices): approving devices is never offered over MCP, where a
        // connector could approve itself or others more power. deviceRequireAdmin() refuses
        // OAuth devices on /api too.
        array(
            'method' => 'GET', 'path' => '/api/devices', 'file' => 'devices-list.php',
            'mcp' => false, 'reason' => 'Device admin happens only in the Personal Dashboard app; it lists device names, IPs and user agents.',
        ),
        array(
            'method' => 'POST', 'path' => '/api/devices/approve', 'file' => 'devices-approve.php',
            'mcp' => false, 'reason' => 'Approving devices happens only in the Personal Dashboard app, never over MCP.',
        ),
        array(
            'method' => 'POST', 'path' => '/api/devices/deny', 'file' => 'devices-deny.php',
            'mcp' => false, 'reason' => 'Device admin happens only in the Personal Dashboard app.',
        ),
        array(
            'method' => 'POST', 'path' => '/api/devices/revoke', 'file' => 'devices-revoke.php',
            'mcp' => false, 'reason' => 'Device admin happens only in the Personal Dashboard app.',
        ),
        // Bank over MCP: every bank tool is behind the 'bank-mcp' unlock (opened only in the
        // app). requireBankingDevice() in bank.php is the access rule; typed input and the
        // screenshot stay app-only.
        array(
            'method' => 'GET', 'path' => '/api/bank/status', 'file' => 'bank-status.php',
            'tool' => array(
                'name' => 'bank_status', 'title' => 'Bank connections',
                'description' => 'The bank connections (id, features, session) and their state: logged-in, logged-out or unknown. workerUp false: the bank worker is down, every state is unknown and lastKnownState holds the saved one.',
                'inputSchema' => $noInput, 'annotations' => $bankRead, 'argsIn' => 'none', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/bank/job', 'file' => 'bank-job-create.php',
            'tool' => array(
                'name' => 'bank_job_start', 'title' => 'Start a bank job',
                'description' => 'Start a job on one bank connection (ids from bank_status); returns the job. Jobs run one at a time per connection. login: the user approves it with BankID on their phone (a bankid-waiting event may carry the reference word to compare); a password or one-time code the bank asks for is typed by the user in the Personal Dashboard app, never here. sync ("Fetch all"): for every configured account, fetches what bank_fetches lists as missing plus the last 30 days (pending rows settle or vanish), in chunks of at most a calendar year, newest first, saved like transactions jobs; progress events tell where it is, a failed chunk is skipped, a lost bank session stops it (failed), and the result lists per account {account, periods, fetched, transactions, failed, error}. It can take several minutes. efaktura: opens each eFaktura not saved yet in the bank (never pays or approves), saves its document (PDF, or a screenshot + HTML when the invoice site has no handler) and metadata; the result counts {found, saved, skipped, failed, none, attention} and lists the invoices. Payments are not jobs here: start them with bank_efaktura_pay or bank_manual_pay. Poll bank_job_get every few seconds while the job is queued or running.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Connection id, from bank_status.'),
                        'action' => array(
                            'type' => 'string', 'enum' => array('login', 'status', 'logout', 'accounts', 'transactions', 'sync', 'efaktura'),
                            'description' => 'login, status (is the session alive), logout, accounts (accounts and balances), transactions (needs params), sync (fetch all missing and recent transactions of every account, then save new eFakturas, no params), efaktura (save every eFaktura not saved yet as a document, no params; see bank_efakturas).',
                        ),
                        'params' => array(
                            'type' => 'object',
                            'description' => 'Only for transactions: {account, from, to}, dates as YYYY-MM-DD. The rows are also saved for bank_transactions.',
                            'properties' => array(
                                'account' => array('type' => 'string', 'description' => 'Account number, from an accounts job.'),
                                'from' => array('type' => 'string', 'description' => 'First date, YYYY-MM-DD.'),
                                'to' => array('type' => 'string', 'description' => 'Last date, YYYY-MM-DD.'),
                            ),
                        ),
                    ),
                    'required' => array('connection', 'action'),
                ),
                'annotations' => $bankChange, 'argsIn' => 'body', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'pattern' => '#^/api/bank/job/([a-z0-9-]+)$#', 'vars' => array('bankJobId'), 'file' => 'bank-job-get.php',
            'tool' => array(
                'name' => 'bank_job_get', 'title' => 'Read a bank job',
                'description' => 'One job: state (queued, running, done, failed, interrupted), events and, when done, result. Poll every few seconds while queued or running. A last event input-needed (kind, prompt) means the user must type that in the Personal Dashboard app (within 2 minutes); bankid-waiting means the user must approve BankID on their phone: tell them its referenceWord (the code word BankID shows) so they can compare it, and for a payment that they must check the amount and the account in the BankID app before approving. The data of input-needed events (a payment to approve, a duplicate payment to confirm) is shown as {redacted: true}: those are answered only in the app.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('id' => array('type' => 'string', 'description' => 'Job id, from bank_job_start.')),
                    'required' => array('id'),
                ),
                'annotations' => $bankRead, 'argsIn' => 'none', 'pathArgs' => array('id' => 'bankJobId'), 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/job/([a-z0-9-]+)/input$#', 'vars' => array('bankJobId'), 'file' => 'bank-job-input.php',
            'mcp' => false, 'reason' => 'Typed BankID passwords and one-time codes are entered, and payments approved, only in the Personal Dashboard app, never over MCP.',
        ),
        array(
            'method' => 'POST', 'path' => '/api/bank/signout-all', 'file' => 'bank-signout-all.php',
            'tool' => array(
                'name' => 'bank_signout_all', 'title' => 'Sign out of all banks',
                'description' => 'Emergency action: log out of every bank and clear the sessions. Takes up to about 90 seconds. It also locks Bank over MCP, so every bank tool is refused afterwards until the user unlocks it again in the app.',
                'inputSchema' => $noInput, 'annotations' => $bankChange, 'argsIn' => 'none', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/bank/audit', 'file' => 'bank-audit.php',
            'tool' => array(
                'name' => 'bank_audit', 'title' => 'Bank audit log',
                'description' => 'The bank audit log, newest first: who did what on which connection (app and worker entries). via mcp marks calls over MCP.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'limit' => array('type' => 'integer', 'minimum' => 1, 'maximum' => 1000, 'description' => 'Max entries (default 200).'),
                        'connection' => array('type' => 'string', 'description' => 'Only this connection id.'),
                    ),
                ),
                'annotations' => $bankRead, 'argsIn' => 'query', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'pattern' => '#^/api/bank/screenshot/([A-Za-z0-9._-]+)$#', 'vars' => array('bankConnection'), 'file' => 'bank-screenshot.php',
            'mcp' => false, 'reason' => 'A binary image of the bank page: view it in the Personal Dashboard app.',
        ),
        array(
            'method' => 'GET', 'path' => '/api/bank/transactions', 'file' => 'bank-transactions.php',
            'tool' => array(
                'name' => 'bank_transactions', 'title' => 'Saved bank transactions',
                'description' => 'Transactions already fetched for one account, from all saved fetches: a newer fetch replaces older rows in its period (pending rows that vanished are gone), then deduplicated. fetches lists the fetched periods. To fetch new ones, start a transactions or sync job with bank_job_start.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Connection id, from bank_status.'),
                        'account' => array('type' => 'string', 'description' => 'Account number.'),
                    ),
                    'required' => array('connection', 'account'),
                ),
                'annotations' => $bankRead, 'argsIn' => 'query', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/bank/accounts', 'file' => 'bank-accounts.php',
            'tool' => array(
                'name' => 'bank_accounts', 'title' => 'Bank accounts',
                'description' => 'The accounts of one connection, also while logged out: [{number, name, balance, currency, subject, paysEfaktura, configured, fetched}]. fetched: in the last accounts job (balance and currency are from it, as of fetchedAt; fetchedAt null = no accounts job saved yet); configured: in the worker\'s config (configuredUnknown true = the worker is down, so configured accounts not fetched are missing). Accounts that only have saved transactions are listed too (name null). For fresh balances start an accounts job with bank_job_start.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Connection id, from bank_status.'),
                    ),
                    'required' => array('connection'),
                ),
                'annotations' => $bankRead, 'argsIn' => 'query', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/bank/fetches', 'file' => 'bank-fetches.php',
            'tool' => array(
                'name' => 'bank_fetches', 'title' => 'Bank fetch status',
                'description' => 'Per account of one connection (only accounts with saved fetches): fetches [{from, to, fetchedAt, count}] newest first, coverage (merged fetched periods), historyComplete (fetched back to 2000-01-01), lastFetchedAt and missing (periods a sync job would still fetch, besides the last 30 days it always refetches).',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Connection id, from bank_status.'),
                    ),
                    'required' => array('connection'),
                ),
                'annotations' => $bankRead, 'argsIn' => 'query', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'path' => '/api/bank/efakturas', 'file' => 'bank-efakturas.php',
            'tool' => array(
                'name' => 'bank_efakturas', 'title' => 'Saved eFakturas',
                'description' => 'The saved eFakturas of every bank as one list (saved by an efaktura or sync job), newest due date first; with connection only the ones that bank listed. Each: connection (the bank that saved it), sender {name, orgNo}, amount, currency, dueDate, kid, creditAccount, status, source {host, kind: pdf|html-print|html-snapshot|none, note}, subject (privat, firma or firma2; null = not set yet) and subjectBy (rule|picked), filed, documents, banks (each bank\'s own listing of it: {<connection>: {seenAt, status, sender, amount, currency, dueDate, kid, creditAccount, documentType}}), bankMismatch ([{field, values: {<connection>: value}}] where the banks disagree on amount, currency, dueDate, kid or creditAccount), payFrom {connection, number, name, chosen} (the account it is paid from, in any bank: the owner\'s choice, else the paysEfaktura account for its subject, else the first) or payFromProblem, payFromOptions [{connection, number, name, default}], and payable / notPayableReason. Invoices whose sender has a rule are filed by subject on the way. attention lists saved files that need a check by hand. Set a subject with bank_invoice_subject, the paying account with bank_invoice_pay_from. kind is "efaktura" or "manual": manual invoices (paper, email, EHF; entered in the Personal Dashboard app) have connection null, a KID or a message, editable and firstToAccount; they are changed only in the app (the subject and pay-from tools refuse them).',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Optional connection id, from bank_status: only the eFakturas that bank listed. Without it: every bank.'),
                    ),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false, 'idempotentHint' => true, 'openWorldHint' => true),
                'argsIn' => 'query', 'unlock' => 'bank-mcp',
            ),
        ),
        // Manual invoices (paper, email, EHF): the app form's endpoints (multipart), app only; over
        // MCP the JSON tools below (bank_manual_invoice_*).
        array(
            'method' => 'POST', 'path' => '/api/bank/invoice/manual', 'file' => 'bank-invoice-manual-create.php',
            'mcp' => false, 'reason' => 'The app form (multipart with the invoice document); over MCP: bank_manual_invoice_create.',
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/invoice/manual/(m-[a-z2-7]{12})$#', 'vars' => array('bankInvoiceId'), 'file' => 'bank-invoice-manual.php',
            'mcp' => false, 'reason' => 'The app form\'s edit (multipart) and delete; over MCP: bank_manual_invoice_edit / bank_manual_invoice_delete.',
        ),
        // Manual invoices and payments over MCP (each payment is approved in
        // BankID, so the app asks for no approval of its own). The
        // multipart form endpoints above stay app only; these take JSON (the document as base64).
        array(
            'method' => 'POST', 'path' => '/api/bank/manual-invoice', 'file' => 'bank-manual-invoice-create.php',
            'tool' => array(
                'name' => 'bank_manual_invoice_create', 'title' => 'Enter a manual invoice',
                'description' => 'Enter a manual invoice (paper, email, EHF), with its document or without one ("No document", e.g. an account transfer), as the app\'s form does: filed at once under its subject (NOT-PAID - <due date> - <amount> kr - <sender>), listed by bank_efakturas with kind manual. The form\'s rules: sender name; org no 9 digits; creditAccount 11 digits with a right check digit; exactly one of kid (2-25 digits with a right check digit) or message (max 140 characters); amount in NOK above 0 (number, or text like "1 234,50"); dueDate YYYY-MM-DD; subject; document optional (none: "No document", e.g. an account transfer; given: a PDF, JPEG or PNG by its bytes, matching contentType, at most 20 MB). A filed invoice with the same account, amount and KID or message is refused (409, details.duplicates) unless saveAnyway is true: ask the user first. Returns the invoice (payable / notPayableReason). Pay it with bank_manual_pay.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => $manualInvoiceProps,
                    'required' => array('sender', 'creditAccount', 'amount', 'dueDate', 'subject'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false, 'idempotentHint' => false, 'openWorldHint' => true),
                'argsIn' => 'body', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/manual-invoice/(m-[a-z2-7]{12})$#', 'vars' => array('bankInvoiceId'), 'file' => 'bank-manual-invoice-edit.php',
            'tool' => array(
                'name' => 'bank_manual_invoice_edit', 'title' => 'Edit a manual invoice',
                'description' => 'Replace the fields of one manual invoice (eInvoiceId m-..., from bank_efakturas): send every field as for bank_manual_invoice_create (read the current ones from bank_efakturas); document is optional (without it the document, or having none, is kept; removeDocument true removes it). Same rules and duplicate warning, except that subject must stay the current one (it decides the account that pays it: only the user changes it, in the app). Only while it is unpaid and no payment of it was started (or that payment failed or was released), and not while a payment job holds it (409). Returns the invoice, renamed and moved when the subject, amount, due date or sender changed.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('eInvoiceId' => array('type' => 'string', 'description' => 'The manual invoice\'s id (m- and 12 characters), from bank_efakturas.')) + $manualInvoiceProps,
                    'required' => array('eInvoiceId', 'sender', 'creditAccount', 'amount', 'dueDate', 'subject'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => true, 'idempotentHint' => true, 'openWorldHint' => true),
                'argsIn' => 'body', 'pathArgs' => array('eInvoiceId' => 'bankInvoiceId'), 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/manual-invoice/(m-[a-z2-7]{12})/delete$#', 'vars' => array('bankInvoiceId'), 'file' => 'bank-manual-invoice-delete.php',
            'tool' => array(
                'name' => 'bank_manual_invoice_delete', 'title' => 'Delete a manual invoice',
                'description' => 'Delete one manual invoice (its folder with the document) entered by mistake. Same rules as Edit: only while unpaid with no payment started (or a failed / released one), not while a payment job holds it. Returns {deleted: <id>}.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('eInvoiceId' => array('type' => 'string', 'description' => 'The manual invoice\'s id (m- and 12 characters), from bank_efakturas.')),
                    'required' => array('eInvoiceId'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => true, 'idempotentHint' => false, 'openWorldHint' => true),
                'argsIn' => 'none', 'pathArgs' => array('eInvoiceId' => 'bankInvoiceId'), 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/bank/mcp-pay/manual', 'file' => 'bank-pay-manual-mcp.php',
            'tool' => array(
                'name' => 'bank_manual_pay', 'title' => 'Pay manual invoices',
                'description' => 'MOVES MONEY. Pay 1-20 payable manual invoices (bank_efakturas: kind manual, payable true) that pay from the same bank; returns {job}: poll it with bank_job_get. There is NO approval in the Personal Dashboard app for this: each payment is approved only in the BankID app on the user\'s phone, one BankID request per payment, whose text shows the amount and the account paid to. Tell the user to check the amount and the account in BankID before approving, and give them the referenceWord of each bankid-waiting event. Only for a bank that signs each payment that way (feature bankIdPerPayment, e.g. Flekkefjord; else refused: pay those in the app). Each payment and the total at most the bank\'s maxMcpPaymentNok (default 10 000 kr), and payments started over MCP at most maxMcpDailyNok (default 20 000 kr) per bank in any 24 hours, else refused before anything is sent. Personal Dashboard checks what the bank will sign against each invoice exactly before BankID starts and stops on any difference; if the bank approves a payment without any BankID step, the job records it, stops the rest and says so: tell the user to check the bank. A bank question (a possible duplicate) is answered in the app.',
                'inputSchema' => $mcpPaySchema,
                'annotations' => $bankChange, 'argsIn' => 'body', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'path' => '/api/bank/mcp-pay/efaktura', 'file' => 'bank-pay-efaktura-mcp.php',
            'tool' => array(
                'name' => 'bank_efaktura_pay', 'title' => 'Pay eFakturas',
                'description' => 'MOVES MONEY. Pay 1-20 payable eFakturas (bank_efakturas: kind efaktura, payable true) that pay from the same bank (feature payments); returns {job}: poll it with bank_job_get. There is NO approval in the Personal Dashboard app for this: the payment is approved only in the bank\'s own BankID step. Tell the user to check the amount and the account in the BankID app before approving, and give them the referenceWord of a bankid-waiting event. Where the bank asks for the BankID password (Storebrand), the user types it in the Personal Dashboard app (input-needed; never here); SpareBank 1 may approve an eFaktura to a pre-approved recipient without BankID. Each payment and the total at most the bank\'s maxMcpPaymentNok (default 10 000 kr), and payments started over MCP at most maxMcpDailyNok (default 20 000 kr) per bank in any 24 hours, else refused before anything is sent. Personal Dashboard checks the bank\'s signing text against each invoice exactly and stops on any difference; if the bank approves a payment without any BankID step, the job records it, stops the rest and says so: tell the user to check the bank. A bank question (a possible duplicate) is answered in the app.',
                'inputSchema' => $mcpPaySchema,
                'annotations' => $bankChange, 'argsIn' => 'body', 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'GET', 'pattern' => '#^/api/bank/invoice/([a-z0-9][a-z0-9-]{0,63})/([A-Za-z0-9_-]{1,64})/document$#', 'vars' => array('bankConnection', 'bankInvoiceId'), 'file' => 'bank-invoice-document.php',
            'mcp' => false, 'reason' => 'A binary document (PDF or image) of the invoice: view it in the Personal Dashboard app.',
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/invoice/([a-z0-9][a-z0-9-]{0,63})/([A-Za-z0-9_-]{1,64})/subject$#', 'vars' => array('bankConnection', 'bankInvoiceId'), 'file' => 'bank-invoice-subject.php',
            'tool' => array(
                'name' => 'bank_invoice_subject', 'title' => 'Set an eFaktura\'s subject',
                'description' => 'Set the accounting subject of one saved eFaktura (ids from bank_efakturas): the invoice is filed under that subject and a rule never changes it later. remember: true also saves a rule for its sender (a commit to bank/efaktura-rules.md), so the sender\'s next eFakturas are filed by themselves. Returns the invoice with its new payFrom. Not for manual invoices (kind manual): those are edited in the Personal Dashboard app.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'Connection id, from bank_status.'),
                        'eInvoiceId' => array('type' => 'string', 'description' => 'eInvoiceId, from bank_efakturas.'),
                        'subject' => array('type' => 'string', 'enum' => array('privat', 'firma', 'firma2'), 'description' => 'Accounting subject.'),
                        'remember' => array('type' => 'boolean', 'description' => 'Also remember this subject for the sender (default false).'),
                    ),
                    'required' => array('connection', 'eInvoiceId', 'subject'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false, 'idempotentHint' => true, 'openWorldHint' => true),
                'argsIn' => 'body', 'pathArgs' => array('connection' => 'bankConnection', 'eInvoiceId' => 'bankInvoiceId'), 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/invoice/([a-z0-9][a-z0-9-]{0,63})/([A-Za-z0-9_-]{1,64})/pay-from$#', 'vars' => array('bankConnection', 'bankInvoiceId'), 'file' => 'bank-invoice-pay-from.php',
            'tool' => array(
                'name' => 'bank_invoice_pay_from', 'title' => 'Choose the account that pays an eFaktura',
                'description' => 'Choose which account (in any bank) pays one filed eFaktura (ids from bank_efakturas): account is one of the invoice\'s payFromOptions {connection, number}, or null to go back to the default (the config\'s paysEfaktura account for its subject, else the first). Only for a filed invoice (subject set) that is not paid and has no payment with an unknown result. Changing the subject later drops the choice. This moves no money: paying is done only in the Personal Dashboard app. Returns the invoice with its new payFrom and payable. Not for manual invoices (kind manual): those are changed only in the app.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array(
                        'connection' => array('type' => 'string', 'description' => 'The invoice\'s connection (the bank that saved it), from bank_efakturas.'),
                        'eInvoiceId' => array('type' => 'string', 'description' => 'eInvoiceId, from bank_efakturas.'),
                        'account' => array(
                            'type' => array('object', 'null'),
                            'description' => 'One of the invoice\'s payFromOptions, or null for the default.',
                            'properties' => array(
                                'connection' => array('type' => 'string', 'description' => 'The bank of the account.'),
                                'number' => array('type' => 'string', 'description' => 'The account number as in payFromOptions.'),
                            ),
                            'required' => array('connection', 'number'),
                        ),
                    ),
                    'required' => array('connection', 'eInvoiceId', 'account'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false, 'idempotentHint' => true, 'openWorldHint' => true),
                'argsIn' => 'body', 'pathArgs' => array('connection' => 'bankConnection', 'eInvoiceId' => 'bankInvoiceId'), 'unlock' => 'bank-mcp',
            ),
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/invoice/([a-z0-9][a-z0-9-]{0,63})/([A-Za-z0-9_-]{1,64})/payment-clear$#', 'vars' => array('bankConnection', 'bankInvoiceId'), 'file' => 'bank-invoice-payment-clear.php',
            'mcp' => false, 'reason' => 'Releasing a payment whose result is unknown (after checking the bank) is done only in the Personal Dashboard app, never over MCP.',
        ),
        array(
            'method' => 'POST', 'pattern' => '#^/api/bank/invoice/([a-z0-9][a-z0-9-]{0,63})/([A-Za-z0-9_-]{1,64})/payment-paid$#', 'vars' => array('bankConnection', 'bankInvoiceId'), 'file' => 'bank-invoice-payment-paid.php',
            'mcp' => false, 'reason' => 'Marking a payment whose result is unknown as paid (after checking the bank) is done only in the Personal Dashboard app, never over MCP.',
        ),
        // Before the status pattern below, which would match "check".
        array(
            'method' => 'POST', 'path' => '/api/status/check', 'file' => 'status-check.php',
            'tool' => array(
                'name' => 'status_check', 'title' => 'Check services now',
                'description' => 'Run the status checks now and return the result. Prefer a single service over a full check (null): a full check can take minutes when services are down. After a timeout, read status_get: the check keeps running and saves its result.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('service' => array('type' => array('string', 'null'), 'description' => 'Service id, or null for all services.')),
                    'required' => array('service'),
                ),
                'annotations' => array('readOnlyHint' => false, 'destructiveHint' => false), 'argsIn' => 'body',
            ),
        ),
        array(
            'method' => 'GET', 'pattern' => '#^/api/status/([a-z0-9-]+)$#', 'vars' => array('statusServiceId'), 'file' => 'status-service.php',
            'tool' => array(
                'name' => 'status_service', 'title' => 'Service status details',
                'description' => 'Status of one service with its checks, endpoints and raw responses.',
                'inputSchema' => array(
                    'type' => 'object',
                    'properties' => array('id' => array('type' => 'string', 'description' => 'Service id, from status_get.')),
                    'required' => array('id'),
                ),
                'annotations' => $readOnly, 'argsIn' => 'none', 'pathArgs' => array('id' => 'statusServiceId'),
            ),
        ),
    );
}

// First route whose path/pattern matches, in table order. The method is not
// checked here: the endpoints enforce it (readJsonBody() for POST).
function apiRouteMatch(string $path): ?array {
    foreach (apiRoutes() as $route) {
        if (isset($route['path'])) {
            if ($route['path'] === $path) {
                return array('route' => $route, 'vars' => array());
            }
        } elseif (preg_match($route['pattern'], $path, $m)) {
            array_shift($m);
            return array('route' => $route, 'vars' => array_combine($route['vars'], $m));
        }
    }
    return null;
}

// Runs the endpoint file with $vars as variables (e.g. $statusServiceId).
// $GLOBALS['pdApiCall'] tells shared code which route runs and whether it came
// through /mcp (requireBankingDevice() in bank.php reads it).
function apiRouteRun(array $route, array $vars, bool $viaMcp = false): void {
    $GLOBALS['pdApiCall'] = array('route' => $route, 'viaMcp' => $viaMcp);
    extract($vars);
    include __DIR__ . '/../api/' . $route['file'];
}

// A regex matching one whole path variable: the capture group of $var in the
// route's pattern (patterns have one plain group per var, no nesting).
function apiRouteVarPattern(array $route, string $var): string {
    preg_match_all('/\(([^()]*)\)/', $route['pattern'], $m);
    $group = $m[1][array_search($var, $route['vars'], true)];
    return '#^(?:' . $group . ')$#D';
}

function apiTools(): array {
    return array_values(array_filter(apiRoutes(), fn($r) => isset($r['tool'])));
}
