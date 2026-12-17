# Dockerfile
# node: the todo_items / todo_item_update MCP tools run the app's own TODO
# model (frontend/todo-model.js) through bin/todo-model-cli.js. Same node
# source as the auto-deploy tools image (node needs libstdc++6).
FROM node:24-slim AS node

FROM php:8.5-cli

# git + ssh: the TODO data lives in a git clone that the backend commits to
# and pushes to GitHub.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git openssh-client libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node

# Manual invoices upload their document (max 20 MB) as multipart; over MCP
# (bank_manual_invoice_create/_edit) as base64 in the JSON body (about 27 MB),
# held in memory a few times while it is decoded.
RUN printf 'upload_max_filesize = 20M\npost_max_size = 32M\nmemory_limit = 256M\n' > /usr/local/etc/php/conf.d/pd-uploads.ini

WORKDIR /app/

COPY . .

CMD ["php", "-S", "0.0.0.0:80", "-t", "/app/webroot", "/app/webroot/index.php"]
