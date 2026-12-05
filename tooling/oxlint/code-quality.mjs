/**
 * Review short local helpers whose only uses are one or two direct calls.
 * Keep externally visible names, callbacks, and type predicates out of the check.
 */
const noTinyFunctions = {
  create(context) {
    function check(binding, fn) {
      if (fn.async || fn.generator || fn.returnType?.typeAnnotation.type === "TSTypePredicate") {
        return;
      }

      const body = fn.body;
      if (!body || body.loc.end.line > body.loc.start.line + 2) return;
      if (
        body.type === "BlockStatement" &&
        (body.body.length !== 1 ||
          body.body[0].type !== "ReturnStatement" ||
          !body.body[0].argument)
      ) {
        return;
      }

      const [variable] = context.sourceCode.getDeclaredVariables(binding);
      if (!variable || variable.defs.length !== 1) return;

      const uses = variable.references.filter((reference) => !reference.init);
      if (uses.length === 0 || uses.length >= 3) return;
      for (const reference of uses) {
        const identifier = reference.identifier;
        const parent = identifier.parent;
        const isRecursiveCall = identifier.start >= fn.start && identifier.start < fn.end;
        if (parent?.type !== "CallExpression" || parent.callee !== identifier || isRecursiveCall) {
          return;
        }
      }

      context.report({
        node: binding.id,
        message:
          "Inline this one-expression helper unless its name captures a meaningful contract.",
      });
    }

    return {
      FunctionDeclaration(node) {
        if (node.id && !node.parent.type.startsWith("Export")) check(node, node);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || node.parent.parent.type.startsWith("Export")) return;
        const fn = node.init;
        if (fn?.type === "ArrowFunctionExpression" || fn?.type === "FunctionExpression") {
          check(node, fn);
        }
      },
    };
  },
};

/** Suggest deferred promises when the executor takes resolver parameters. */
const preferPromiseWithResolvers = {
  create(context) {
    return {
      NewExpression(node) {
        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "Promise" ||
          !context.sourceCode.isGlobalReference(node.callee)
        ) {
          return;
        }

        const executor = node.arguments[0];
        if (
          (executor?.type === "ArrowFunctionExpression" ||
            executor?.type === "FunctionExpression") &&
          executor.params.length > 0
        ) {
          context.report({
            node,
            message:
              "Prefer Promise.withResolvers() when you need to resolve a promise externally.",
          });
        }
      },
    };
  },
};

/** Flag unchecked inline object shapes used immediately for a property read. */
const noInlineCastAccess = {
  create(context) {
    return {
      MemberExpression(node) {
        const object = node.object;
        if (object.type === "TSAsExpression" && object.typeAnnotation.type === "TSTypeLiteral") {
          context.report({
            node: object,
            message: "Narrow or validate the value before reading this property.",
          });
        }
      },
    };
  },
};

/** Flag deprecated API markers for review while leaving compatibility decisions to the author. */
const noDeprecatedLeftovers = {
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (
            comment.type === "Block" &&
            comment.value.startsWith("*") &&
            /^\s*\*\s*@deprecated\b/m.test(comment.value)
          ) {
            context.report({
              loc: comment.loc,
              message:
                "Finish migrating callers, or document why this API must remain for compatibility.",
            });
          }
        }
      },
    };
  },
};

/** Warn on awaited imports with a known path; runtime-selected paths are intentional. */
const noDynamicImport = {
  create(context) {
    return {
      AwaitExpression(node) {
        const load = node.argument;
        if (load.type !== "ImportExpression") return;
        const path = load.source;
        if (
          (path.type === "Literal" && typeof path.value === "string") ||
          (path.type === "TemplateLiteral" && path.expressions.length === 0)
        ) {
          context.report({
            node: load,
            message: "Use a static import unless this module must load lazily or optionally.",
          });
        }
      },
    };
  },
};

/** Review local copies of a generic object guard; a shared exported guard may be intentional. */
const noLocalIsRecord = {
  create(context) {
    function check(node, declaration) {
      if (node.id?.name !== "isRecord" || declaration.parent.type.startsWith("Export")) return;
      const [variable] = context.sourceCode.getDeclaredVariables(node);
      if (
        variable?.references.some(({ identifier }) => identifier.parent.type.startsWith("Export"))
      ) {
        return;
      }

      context.report({
        node: node.id,
        message: "Validate the fields you need or reuse a shared guard.",
      });
    }

    return {
      FunctionDeclaration(node) {
        check(node, node);
      },
      VariableDeclarator(node) {
        if (
          node.init?.type === "ArrowFunctionExpression" ||
          node.init?.type === "FunctionExpression"
        ) {
          check(node, node.parent);
        }
      },
    };
  },
};

/** Keep concrete signatures independent from the functions that happen to return their types. */
const noReturnType = {
  create(context) {
    return {
      TSTypeReference(node) {
        if (
          node.typeName.name === "ReturnType" &&
          node.typeArguments?.params[0]?.type === "TSTypeQuery" &&
          isUnshadowed(context.sourceCode, node.typeName)
        ) {
          context.report({
            node,
            message: "Prefer the named result type from the module that owns this function.",
          });
        }
      },
    };
  },
};

/** These names may come from platform ambient types instead of Oxlint's configured globals. */
function isUnshadowed(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable.defs.length === 0;
  }
  return true;
}

/** Discourage real delays in tests while allowing local fake timer implementations. */
const noTestTimers = {
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        let timerName;
        if (callee.type === "Identifier" && isUnshadowed(context.sourceCode, callee)) {
          timerName = callee.name;
        }
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier" &&
          isUnshadowed(context.sourceCode, callee.object)
        ) {
          const object = callee.object.name;
          if (["globalThis", "window", "self"].includes(object)) timerName = callee.property.name;
          if (object === "Bun" && callee.property.name === "sleep") timerName = "Bun.sleep";
        }

        if (["setTimeout", "setInterval", "Bun.sleep"].includes(timerName)) {
          context.report({
            node: callee,
            message: "Drive a fake clock or await the event that signals completion.",
          });
        }
      },
    };
  },
};

/** Compare simple handle references without assuming arbitrary expressions are safe to re-evaluate. */
function guardsSameTimer(sourceCode, test, argument) {
  let handle = test;
  if (test.type === "BinaryExpression" && ["!=", "!=="].includes(test.operator)) {
    const absent = test.right;
    if (
      (absent.type === "Literal" && absent.value === null) ||
      (absent.type === "Identifier" &&
        absent.name === "undefined" &&
        isUnshadowed(sourceCode, absent))
    ) {
      handle = test.left;
    }
  }

  if (handle.type === "Identifier") {
    return argument.type === "Identifier" && handle.name === argument.name;
  }
  return (
    handle.type === "MemberExpression" &&
    argument.type === "MemberExpression" &&
    handle.object.type === "ThisExpression" &&
    argument.object.type === "ThisExpression" &&
    !handle.computed &&
    !argument.computed &&
    handle.property.type === argument.property.type &&
    handle.property.name === argument.property.name
  );
}

/** Avoid guards whose entire branch clears the same timer handle. */
const noRedundantClearGuard = {
  create(context) {
    return {
      IfStatement(node) {
        if (node.alternate) return;
        let statement = node.consequent;
        if (statement.type === "BlockStatement") {
          if (statement.body.length !== 1) return;
          statement = statement.body[0];
        }
        if (statement.type !== "ExpressionStatement") return;

        const call = statement.expression;
        if (
          call.type !== "CallExpression" ||
          call.optional ||
          call.callee.type !== "Identifier" ||
          !["clearTimeout", "clearInterval", "clearImmediate"].includes(call.callee.name) ||
          !isUnshadowed(context.sourceCode, call.callee) ||
          call.arguments.length !== 1
        ) {
          return;
        }

        if (guardsSameTimer(context.sourceCode, node.test, call.arguments[0])) {
          context.report({
            node,
            message: "Clear this timer directly; an absent handle is already a no-op.",
          });
        }
      },
    };
  },
};

/** Only a small collection with distinct static string keys is a candidate for a record. */
function hasLiteralStringKeys(entries, isMap) {
  if (
    entries?.type !== "ArrayExpression" ||
    entries.elements.length === 0 ||
    entries.elements.length > 12
  ) {
    return false;
  }

  const keys = new Set();
  for (const entry of entries.elements) {
    if (isMap && (entry?.type !== "ArrayExpression" || entry.elements.length !== 2)) return false;
    const key = isMap ? entry.elements[0] : entry;
    if (key?.type !== "Literal" || typeof key.value !== "string" || keys.has(key.value))
      return false;
    keys.add(key.value);
  }
  return true;
}

/** Mutation, iteration, or passing the collection elsewhere rules out a static lookup. */
function usesOnlyLookups(references, isMap) {
  const uses = references.filter((reference) => !reference.init);
  if (uses.length === 0) return false;

  return uses.every(({ identifier }) => {
    const member = identifier.parent;
    return (
      member?.type === "MemberExpression" &&
      member.object === identifier &&
      !member.computed &&
      (member.property.name === "has" || (isMap && member.property.name === "get")) &&
      member.parent?.type === "CallExpression" &&
      member.parent.callee === member
    );
  });
}

/** Suggest records only for small literal collections used exclusively for lookups. */
const preferRecord = {
  create(context) {
    return {
      VariableDeclarator(node) {
        const collection = node.init;
        if (
          node.id.type !== "Identifier" ||
          node.parent.kind !== "const" ||
          node.parent.parent.type.startsWith("Export") ||
          collection?.type !== "NewExpression" ||
          collection.callee.type !== "Identifier" ||
          !["Set", "Map"].includes(collection.callee.name) ||
          !context.sourceCode.isGlobalReference(collection.callee)
        ) {
          return;
        }

        const isMap = collection.callee.name === "Map";
        if (!hasLiteralStringKeys(collection.arguments[0], isMap)) return;

        const [variable] = context.sourceCode.getDeclaredVariables(node);
        if (!variable || !usesOnlyLookups(variable.references, isMap)) return;

        context.report({
          node: collection,
          message:
            "Consider a Record for this static lookup; preserve own-key and missing-key behavior.",
        });
      },
    };
  },
};

/**
 * Server domain tiers (packages/server/src), lowest first: platform/infra and
 * workspaces/auth at the bottom, gateway above them, chatroom above gateway,
 * workers/acp above chatroom, and telemetry/notifications as sinks.
 * See openspec/changes/package-boundary-maps/design.md.
 */
const SERVER_DOMAIN_TIERS = {
  auth: 0,
  db: 0,
  http: 0,
  jobs: 0,
  live: 0,
  logging: 0,
  ports: 0,
  "rate-limit": 0,
  secrets: 0,
  system: 0,
  trpc: 0,
  workspaces: 0,
  e2ee: 1,
  files: 1,
  preferences: 1,
  projects: 1,
  gateway: 2,
  limits: 2,
  subscriptions: 2,
  chats: 3,
  tools: 3,
  usage: 3,
  acp: 4,
  workers: 4,
  notifications: 5,
  telemetry: 5,
};

/** Composition-root files that legitimately wire every domain. */
const SERVER_COMPOSITION_FILES = {
  "http/app.ts": true,
  "http/services.ts": true,
  "jobs/handlers.ts": true,
  "trpc/router.ts": true,
};

/** Whole domains exempt from the boundary: offline import tooling and test wiring. */
const SERVER_EXEMPT_DOMAINS = {
  importer: true,
  test: true,
};

/**
 * Existing upward imports kept explicitly until their extraction change removes
 * them (key: "<importer file relative to src/>><target domain>"). Prune an entry
 * in the same commit that removes the last import it covers; the removal change
 * for each edge is recorded in the boundary-maps design.
 */
const SERVER_BOUNDARY_ALLOWLIST = {
  "acp/interactions.ts>notifications": true,
  "acp/lifecycle.ts>notifications": true,
  "chats/router.ts>acp": true,
  "chats/router.ts>telemetry": true,
  "chats/router.ts>workers": true,
  "chats/turn.ts>acp": true,
  "chats/turn.ts>notifications": true,
  "e2ee/router.ts>chats": true,
  "e2ee/router.ts>workers": true,
  "gateway/completions.ts>telemetry": true,
  "limits/events.ts>notifications": true,
  "limits/limits.test.ts>notifications": true,
  "tools/runtime.ts>workers": true,
  "usage/local.ts>workers": true,
};

/** First path segment of a src-relative path, or "(root)" for src-level files. */
function serverDomainOf(relativePath) {
  const slash = relativePath.indexOf("/");
  return slash === -1 ? "(root)" : relativePath.slice(0, slash);
}

/** Lexically resolve a specifier to a src-relative path; null for bare specifiers. */
function resolveServerRelativePath(importerRelativePath, source) {
  let parts;
  if (source.startsWith("@/")) {
    parts = [];
  } else if (source.startsWith(".")) {
    parts = importerRelativePath.split("/").slice(0, -1);
  } else {
    return null;
  }
  for (const segment of source.replace(/^@\//, "").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

/** Type-only declarations create no runtime edge and are exempt. */
function isTypeOnlyDeclaration(node) {
  if (node.importKind === "type" || node.exportKind === "type") return true;
  const specifiers = node.specifiers;
  return (
    Array.isArray(specifiers) &&
    specifiers.length > 0 &&
    specifiers.every((specifier) => specifier.importKind === "type")
  );
}

/** Forbid runtime imports from a packages/server/src domain into a higher tier. */
const noCrossDomainImports = {
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const marker = filename.match(/^(.*\/packages\/server\/src)\/(.+)$/);
    if (!marker) return {};
    const importerPath = marker[2];
    const importerDomain = serverDomainOf(importerPath);
    if (SERVER_EXEMPT_DOMAINS[importerDomain] || SERVER_COMPOSITION_FILES[importerPath]) return {};
    const importerTier = SERVER_DOMAIN_TIERS[importerDomain];
    if (importerTier === undefined) return {};

    function check(node, source) {
      if (typeof source !== "string" || isTypeOnlyDeclaration(node)) return;
      const targetPath = resolveServerRelativePath(importerPath, source);
      if (targetPath === null) return;
      const targetDomain = serverDomainOf(targetPath);
      if (targetDomain === importerDomain || targetDomain === "(root)") return;
      const targetTier = SERVER_DOMAIN_TIERS[targetDomain];
      if (targetTier === undefined || targetTier <= importerTier) return;
      if (SERVER_BOUNDARY_ALLOWLIST[`${importerPath}>${targetDomain}`]) return;
      context.report({
        node: node.source ?? node,
        message: `${importerDomain} (tier ${importerTier}) must not import ${targetDomain} (tier ${targetTier}); depend on a lower tier, a port, or the jobs outbox instead (see openspec/changes/package-boundary-maps/design.md).`,
      });
    }

    return {
      ImportDeclaration(node) {
        check(node, node.source?.value);
      },
      ExportAllDeclaration(node) {
        check(node, node.source?.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node, node.source.value);
      },
      ImportExpression(node) {
        if (node.source?.type === "Literal") check(node, node.source.value);
      },
    };
  },
};

export default {
  meta: { name: "code-quality" },
  rules: {
    "no-cross-domain-imports": noCrossDomainImports,
    "no-deprecated-leftovers": noDeprecatedLeftovers,
    "no-inline-cast-access": noInlineCastAccess,
    "no-local-is-record": noLocalIsRecord,
    "no-real-timers-in-tests": noTestTimers,
    "no-redundant-timer-guard": noRedundantClearGuard,
    "no-tiny-functions": noTinyFunctions,
    "prefer-named-return-types": noReturnType,
    "prefer-promise-with-resolvers": preferPromiseWithResolvers,
    "prefer-record-for-static-lookups": preferRecord,
    "prefer-static-imports": noDynamicImport,
  },
};
