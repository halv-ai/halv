// A result that arrives after an `await` or in a promise callback can belong to
// an older request, or to an owner that is no longer on screen. The rule walks
// each function in execution order and asks one question at every state change:
// did an `isCurrent()` check run after the last wait? An operation that begins
// before that check is reported too, because its own check cannot answer this.

const PROMISE_CALLS = new Set(["then", "catch", "finally"]);
// These run their callback before they return, so no wait comes in between.
const SYNC_METHODS = new Set(["every", "filter", "find", "flatMap", "forEach", "map", "reduce", "some", "sort"]);
const SYNC_FUNCTIONS = new Set(["flushSync", "startTransition"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"]);
const STORE = /[sS]tore$/;
// These read, or start a read: they bring the present data, whoever asks for it.
const STORE_READ = /^((get|has|is|list|load|read|refresh|subscribe|when)([A-Z]|$)|noteFor$)/;

const FRESH = { stale: false };
const STALE = { stale: true };

/** `null` is a path that ended, such as after `return`. */
const merge = (a, b) => (a && b ? (a.stale ? a : b) : (a ?? b));

const methodName = (callee) =>
  callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" ? callee.property.name : null;

const isUseState = (node) =>
  node?.type === "CallExpression" &&
  ((node.callee.type === "Identifier" && node.callee.name === "useState") || methodName(node.callee) === "useState");

const isCurrentCheck = (node) =>
  node.type === "CallExpression" && node.arguments.length === 0 && methodName(node.callee) === "isCurrent";

export const staleAsyncResult = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unchecked:
        "`{{name}}` changes state after a wait without a check that this result is still wanted. A newer request or another owner can already be on screen. Before the first await, start the work with `const operation = scope.begin(key)` (`useOperationScope` from src/operationScope.ts). Put `if (!operation.isCurrent()) return;` after the last await and before this change. A mounted check is not enough. A store write that belongs to its owner takes `operation.owner` as its first argument.",
      lateBegin:
        "`{{name}}` starts an operation after a wait. Its `isCurrent()` says nothing about the result of that wait, and it can cancel a newer operation with the same key. Move `const operation = scope.begin(key)` above the first await. If this is a second piece of work, put `if (!operation.isCurrent()) return;` for the first operation before this call.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const reported = new Set();
    // The loops and switches that `break` and `continue` leave, and the open `try` parts.
    let jumps = [];
    let tries = [];

    const definitionOf = (node) => {
      if (node?.type !== "Identifier") return undefined;
      for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
        const binding = scope.set.get(node.name);
        if (binding) return binding.defs[0]?.node;
      }
      return undefined;
    };
    const isStateSetter = (node) => {
      const definition = definitionOf(node);
      if (definition?.type !== "VariableDeclarator" || definition.id.type !== "ArrayPattern" || !isUseState(definition.init)) return false;
      const setter = definition.id.elements[1];
      return setter?.type === "Identifier" && setter.name === node.name;
    };
    const isOwnerOfOperation = (node) =>
      node?.type === "MemberExpression" && methodName(node) === "owner" && isBegin(definitionOf(node.object)?.init);
    const isBegin = (node) => node?.type === "CallExpression" && methodName(node.callee) === "begin";
    const isStoreMember = (node) => {
      const method = methodName(node);
      if (!method || STORE_READ.test(method)) return false;
      const store = node.object.type === "Identifier" ? node.object.name : methodName(node.object);
      return store !== null && STORE.test(store);
    };
    const changesState = (node) => isStateSetter(node) || isStoreMember(node);

    // Other objects have a `begin()` too. Only the one of a scope takes a key.
    const startsOperation = (node) => isBegin(node) && node.arguments.length === 1;

    const report = (node, messageId = "unchecked") => {
      if (reported.has(node)) return;
      reported.add(node);
      const callee = node.type === "CallExpression" ? node.callee : node;
      context.report({ node, messageId, data: { name: sourceCode.getText(callee) } });
    };

    const wait = () => {
      for (const open of tries) open.waited = true;
      return STALE;
    };

    function runFunction(node, state) {
      const outer = [jumps, tries];
      [jumps, tries] = [[], []];
      let current = state;
      for (const param of node.params) current = run(param, current);
      run(node.body, current);
      [jumps, tries] = outer;
    }

    // The state in which a function written inside another one starts.
    function entryOf(node, state) {
      const call = node.parent;
      if (call?.type !== "CallExpression") return FRESH;
      if (call.callee === node) return state;
      const method = methodName(call.callee);
      if (PROMISE_CALLS.has(method)) return STALE;
      const runsNow = SYNC_METHODS.has(method) || SYNC_FUNCTIONS.has(method ?? call.callee.name);
      return runsNow ? state : FRESH;
    }

    const runAll = (nodes, state) => nodes.reduce((current, node) => run(node, current), state);

    function runChildren(node, state) {
      let current = state;
      for (const key of sourceCode.visitorKeys[node.type] ?? []) {
        const child = node[key];
        current = Array.isArray(child) ? runAll(child, current) : run(child, current);
      }
      return current;
    }

    function runCall(node, state) {
      const current = runChildren(node, state);
      if (current === null) return null;
      if (PROMISE_CALLS.has(methodName(node.callee))) {
        for (const callback of node.arguments) if (changesState(callback)) report(callback);
      }
      if (current.stale && changesState(node.callee) && !isOwnerOfOperation(node.arguments[0])) report(node);
      if (current.stale && startsOperation(node)) report(node, "lateBegin");
      return current;
    }

    /** The states after `node` is true and after it is false. */
    function branch(node, state) {
      if (state === null) return [null, null];
      if (isCurrentCheck(node)) {
        const after = run(node.callee.object, state);
        return [after && FRESH, after];
      }
      if (node.type === "ChainExpression") return branch(node.expression, state);
      if (node.type === "Literal" && typeof node.value === "boolean") return node.value ? [state, null] : [null, state];
      if (node.type === "UnaryExpression" && node.operator === "!") return branch(node.argument, state).reverse();
      if (node.type === "LogicalExpression" && node.operator !== "??") {
        const [leftTrue, leftFalse] = branch(node.left, state);
        if (node.operator === "&&") {
          const [rightTrue, rightFalse] = branch(node.right, leftTrue);
          return [rightTrue, merge(leftFalse, rightFalse)];
        }
        const [rightTrue, rightFalse] = branch(node.right, leftFalse);
        return [merge(leftTrue, rightTrue), rightFalse];
      }
      const after = run(node, state);
      return [after, after];
    }

    function runLoop(node, state) {
      const jump = { label: node.parent.type === "LabeledStatement" ? node.parent.label.name : null, loop: true, broke: null, continued: null };
      jumps.push(jump);
      let entry = run(node.type === "ForStatement" ? node.init : node.right, state);
      let left = null;
      // The second pass sees the state that the first one leaves behind.
      for (let pass = 0; pass < 2; pass += 1) {
        let end;
        if (node.type === "DoWhileStatement") {
          const [again, done] = branch(node.test, merge(run(node.body, entry), jump.continued));
          [end, left] = [again, merge(left, done)];
        } else if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
          const next = entry && node.await ? wait() : entry;
          left = merge(left, next);
          end = merge(run(node.body, run(node.left, next)), jump.continued);
        } else {
          const [enter, done] = node.test ? branch(node.test, entry) : [entry, null];
          left = merge(left, done);
          end = run(node.update, merge(run(node.body, enter), jump.continued));
        }
        entry = merge(entry, end);
      }
      jumps.pop();
      return merge(left, jump.broke);
    }

    function runSwitch(node, state) {
      const jump = { label: null, loop: false, broke: null, continued: null };
      jumps.push(jump);
      let unmatched = run(node.discriminant, state);
      let current = null;
      for (const item of node.cases) {
        unmatched = run(item.test, unmatched);
        current = runAll(item.consequent, merge(current, unmatched));
      }
      jumps.pop();
      const skipped = node.cases.some((item) => item.test === null) ? null : unmatched;
      return merge(merge(current, skipped), jump.broke);
    }

    function runTry(node, state) {
      // A rejected `await` enters the handler, and every exit enters the finalizer.
      const block = { waited: false };
      const whole = { waited: false };
      tries.push(whole, block);
      let end = run(node.block, state);
      tries.pop();
      if (node.handler) end = merge(end, run(node.handler.body, block.waited ? STALE : state));
      tries.pop();
      if (!node.finalizer) return end;
      run(node.finalizer, whole.waited ? STALE : state);
      return run(node.finalizer, end);
    }

    function runJump(node, state) {
      const target = jumps.findLast((jump) =>
        node.label ? jump.label === node.label.name : jump.loop || node.type === "BreakStatement");
      if (target) {
        const kind = node.type === "BreakStatement" ? "broke" : "continued";
        target[kind] = merge(target[kind], state);
      }
      return null;
    }

    function run(node, state) {
      if (!node || state === null) return state;
      if (FUNCTIONS.has(node.type)) {
        runFunction(node, entryOf(node, state));
        return state;
      }
      switch (node.type) {
        case "AwaitExpression":
          runChildren(node, state);
          return wait();
        case "CallExpression":
          return runCall(node, state);
        case "LogicalExpression": {
          if (node.operator === "??") {
            const left = run(node.left, state);
            return merge(left, run(node.right, left));
          }
          const [whenTrue, whenFalse] = branch(node, state);
          return merge(whenTrue, whenFalse);
        }
        case "ConditionalExpression":
        case "IfStatement": {
          const [whenTrue, whenFalse] = branch(node.test, state);
          return merge(run(node.consequent, whenTrue), run(node.alternate, whenFalse));
        }
        case "DoWhileStatement":
        case "ForInStatement":
        case "ForOfStatement":
        case "ForStatement":
        case "WhileStatement":
          return runLoop(node, state);
        case "SwitchStatement":
          return runSwitch(node, state);
        case "TryStatement":
          return runTry(node, state);
        case "BreakStatement":
        case "ContinueStatement":
          return runJump(node, state);
        case "ReturnStatement":
        case "ThrowStatement":
          run(node.argument, state);
          return null;
        default:
          return runChildren(node, state);
      }
    }

    return {
      Program(node) {
        runChildren(node, FRESH);
      },
    };
  },
};
