FROM node:24-bookworm-slim
WORKDIR /opt/spool-test
COPY tests/helpers/synthetic-intake-spool.mjs ./tests/helpers/synthetic-intake-spool.mjs
COPY tests/helpers/spool-isolation-canary.mjs ./tests/helpers/spool-isolation-canary.mjs
COPY tests/synthetic-intake-spool.test.mjs ./tests/synthetic-intake-spool.test.mjs
USER 10001:10001
CMD ["node", "tests/helpers/spool-isolation-canary.mjs"]
