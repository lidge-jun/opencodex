"use strict";

const { BOT_LOGIN } = require("./issue-translation.cjs");
const HASH_A = "aaaaaaaaaaaaaaaa";
const HASH_B = "bbbbbbbbbbbbbbbb";
const ORPHAN_MARKER = `<!-- opencodex-issue-inline-translator-control-state-v2:${"a".repeat(16)} -->`;

const SOURCE = [
  "### Was funktioniert nicht?",
  "Der Proxy startet nicht nach dem Update.",
  "### Schritte",
  "1. ocx start",
  "2. Fehler in der Konsole",
].join("\n");

function botComment(body, id = 1) {
  return { id, user: { login: BOT_LOGIN }, body };
}

function mockGithub(handlers = {}) {
  const calls = [];
  const github = {
    paginate: async (_fn, args) => {
      calls.push(["paginate", args]);
      return handlers.listComments || [];
    },
    rest: {
      issues: {
        listComments: async (args) => {
          calls.push(["list", args]);
          return { data: handlers.listComments || [] };
        },
        createComment: async (args) => {
          calls.push(["create", args]);
          if (handlers.create) return handlers.create(args);
          return { data: { id: handlers.nextId || 99, body: args.body, user: { login: BOT_LOGIN } } };
        },
        updateComment: async (args) => {
          calls.push(["update", args]);
          if (handlers.update) return handlers.update(args);
          return { data: { id: args.comment_id, body: args.body, user: { login: BOT_LOGIN } } };
        },
        deleteComment: async (args) => {
          calls.push(["delete", args]);
          if (handlers.delete) return handlers.delete(args);
          return {};
        },
        update: async (args) => {
          calls.push(["issueUpdate", args]);
          if (handlers.issueUpdate) return handlers.issueUpdate(args);
          return { data: args };
        },
      },
    },
  };
  return { github, calls };
}

module.exports = { HASH_A, HASH_B, ORPHAN_MARKER, SOURCE, botComment, mockGithub };
