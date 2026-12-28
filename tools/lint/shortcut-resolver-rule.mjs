// Which chord a component acts on comes from one table (src/shortcuts.ts). A
// component that compares a key with a modifier itself does not follow a
// remapped or reserved shortcut. The rule collects what must be true at each
// condition, so nested checks and early returns count too. A modifier that
// must be up, a plain Enter, arrow or Escape, and a Shift that only picks the
// direction of a plain key are fine.

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const MODIFIERS = new Set(["shiftKey", "ctrlKey", "altKey", "metaKey"]);
const KEY_FIELDS = new Set(["key", "code"]);
const CASE_CALLS = new Set(["toLowerCase", "toUpperCase"]);
const LIST_CALLS = new Set(["includes", "has", "test"]);
const STATE_CALLS = new Set(["getModifierState"]);
const MATCHERS = new Set(["shortcutMatchesEvent", "shortcutDigitForEvent"]);
const EXITS = new Set(["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);
const FLIPPED = { "&&": "||", "||": "&&" };
// Holding a modifier down is not a chord.
const MODIFIER_NAME = /^(?:Shift|Control|Alt|Meta)/;

const NOTHING = { keys: [], modifiers: [] };

const both = (left, right) => ({
  keys: [...left.keys, ...right.keys],
  modifiers: [...left.modifiers, ...right.modifiers],
});

// With `a || b`, only what each side needs is certain.
const shared = (left, right) => (left.length > 0 && right.length > 0 ? [...left, ...right] : []);
const either = (left, right) => ({
  keys: shared(left.keys, right.keys),
  modifiers: shared(left.modifiers, right.modifiers),
});

const isMember = (node, names) =>
  node?.type === "MemberExpression" && !node.computed && node.property.type === "Identifier" && names.has(node.property.name);

const exits = (node) => {
  const last = node.type === "BlockStatement" ? node.body.at(-1) : node;
  return last !== undefined && EXITS.has(last.type);
};
const onlyExits = (node) => exits(node) && (node.type !== "BlockStatement" || node.body.length === 1);

const statementsOf = (node) => {
  if (node.type === "BlockStatement" || node.type === "Program") return node.body;
  return node.type === "SwitchCase" ? node.consequent : [];
};

const FIX =
  "Add the action to `shortcutDefinitions` or `fixedShortcutDefinitions` in src/shortcuts.ts and call `eventMatchesAction(event, id, overrides)` here.";

export const shortcutResolver = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      ownRule: `This compares a key with a modifier outside the shortcut resolver, so it ignores remapped and reserved shortcuts. ${FIX}`,
      literalChord: `This chord is not in the shortcut table, so it ignores remapped and reserved shortcuts. ${FIX}`,
    },
  },
  create(context) {
    const reported = new Set();

    const definitionOf = (node) => {
      if (node?.type !== "Identifier") return undefined;
      for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
        const binding = scope.set.get(node.name);
        if (binding) return binding.defs[0];
      }
      return undefined;
    };
    const constantOf = (node) => {
      const definition = definitionOf(node);
      return definition?.parent?.kind === "const" && definition.node.id.type === "Identifier" ? definition.node.init : null;
    };
    // The field of `const { key: name } = event` or `({ key }) => ...`.
    const destructuredField = (node) => {
      const name = definitionOf(node)?.name;
      const property = name?.parent?.type === "AssignmentPattern" ? name.parent.parent : name?.parent;
      return property?.type === "Property" && property.parent.type === "ObjectPattern" && property.key.type === "Identifier"
        ? property.key.name
        : null;
    };

    const readsKey = (node) => {
      if (node?.type === "ChainExpression") return readsKey(node.expression);
      if (node?.type === "CallExpression" && isMember(node.callee, CASE_CALLS)) return readsKey(node.callee.object);
      if (isMember(node, KEY_FIELDS)) return true;
      const constant = constantOf(node);
      return constant ? readsKey(constant) : KEY_FIELDS.has(destructuredField(node));
    };
    const isKeyName = (node) => {
      const value = constantOf(node) ?? node;
      return value?.type === "Literal" && typeof value.value === "string" && !MODIFIER_NAME.test(value.value);
    };
    const testsKeyList = (node) => {
      if (node.callee.type === "Identifier") return node.callee.name === "isTabKey";
      if (!isMember(node.callee, LIST_CALLS) || !readsKey(node.arguments[0])) return false;
      const list = constantOf(node.callee.object) ?? node.callee.object;
      const items = list.type === "NewExpression" ? list.arguments[0] : list;
      return items?.type !== "ArrayExpression" || items.elements.some(isKeyName);
    };

    const knownFromEquality = (node, truth) => {
      if (!EQUALITY.has(node.operator)) return NOTHING;
      const equal = node.operator.startsWith("=") === truth;
      for (const [side, other] of [[node.left, node.right], [node.right, node.left]]) {
        if (other.type === "Literal" && typeof other.value === "boolean") return known(side, other.value === equal);
        if (equal && readsKey(side) && isKeyName(other)) return { keys: [node], modifiers: [] };
      }
      return NOTHING;
    };

    // The keys and modifiers that must be down when `node` is `truth`.
    function known(node, truth) {
      switch (node?.type) {
        case "ChainExpression":
        case "TSNonNullExpression":
        case "TSAsExpression":
          return known(node.expression, truth);
        case "UnaryExpression":
          return node.operator === "!" ? known(node.argument, !truth) : NOTHING;
        case "LogicalExpression": {
          const operator = truth ? node.operator : FLIPPED[node.operator];
          if (operator === "&&") return both(known(node.left, truth), known(node.right, truth));
          return operator === "||" ? either(known(node.left, truth), known(node.right, truth)) : NOTHING;
        }
        case "ConditionalExpression": {
          const branches = [[node.consequent, true], [node.alternate, false]]
            .filter(([branch]) => branch.type !== "Literal" || Boolean(branch.value) === truth)
            .map(([branch, taken]) => both(known(node.test, taken), known(branch, truth)));
          return branches.length > 0 ? branches.reduce(either) : NOTHING;
        }
        case "BinaryExpression":
          return knownFromEquality(node, truth);
        case "CallExpression":
          if (truth && testsKeyList(node)) return { keys: [node], modifiers: [] };
          return truth && isMember(node.callee, STATE_CALLS) ? { keys: [], modifiers: [node] } : NOTHING;
        case "Identifier": {
          const constant = constantOf(node);
          if (constant) return known(constant, truth);
          return truth && MODIFIERS.has(destructuredField(node)) ? { keys: [], modifiers: [node] } : NOTHING;
        }
        case "MemberExpression":
          return truth && isMember(node, MODIFIERS) ? { keys: [], modifiers: [node] } : NOTHING;
        default:
          return NOTHING;
      }
    }

    // The keys and modifiers that must be down for the code at `node` to run.
    // The search stops at the function that holds it.
    const reached = (node) => {
      let facts = NOTHING;
      let child = node;
      while (child.parent && !FUNCTIONS.has(child.type)) {
        const parent = child.parent;
        if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
          if (child !== parent.test) facts = both(facts, known(parent.test, child === parent.consequent));
        } else if (parent.type === "LogicalExpression" && child === parent.right && parent.operator !== "??") {
          facts = both(facts, known(parent.left, parent.operator === "&&"));
        } else if (parent.type === "SwitchCase" && child !== parent.test) {
          if (readsKey(parent.parent.discriminant) && isKeyName(parent.test)) facts = both(facts, { keys: [parent.test], modifiers: [] });
        }
        const statements = statementsOf(parent);
        for (const earlier of statements.slice(0, Math.max(statements.indexOf(child), 0))) {
          if (earlier.type === "IfStatement" && exits(earlier.consequent)) facts = both(facts, known(earlier.test, false));
        }
        child = parent;
      }
      return facts;
    };

    const isShift = (node) =>
      isMember(node, new Set(["shiftKey"])) || (node.type === "Identifier" && destructuredField(node) === "shiftKey");

    const check = (node, truth = true) => {
      const own = known(node, truth);
      if (own.keys.length === 0 && own.modifiers.length === 0) return;
      const { keys, modifiers } = both(own, reached(node));
      if (keys.length === 0 || modifiers.length === 0 || keys.some((key) => reported.has(key))) return;
      for (const key of keys) reported.add(key);
      context.report({ node: keys[0], messageId: "ownRule" });
    };

    return {
      IfStatement(node) {
        // `if (event.shiftKey) return;` lets the chord pass.
        const letsShiftPass = onlyExits(node.consequent) && known(node.test, true).modifiers.every(isShift);
        if (!letsShiftPass) check(node.test);
        if (exits(node.consequent)) check(node.test, false);
      },
      ConditionalExpression(node) {
        const { keys, modifiers } = known(node.test, true);
        const picksDirection = keys.length === 0 && modifiers.every(isShift);
        if (!picksDirection) check(node.test);
      },
      LogicalExpression(node) {
        // The statement around it checks the whole condition.
        if (!["LogicalExpression", "IfStatement", "ConditionalExpression"].includes(node.parent.type)) check(node);
      },
      ReturnStatement(node) {
        if (node.argument) check(node.argument);
      },
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || !MATCHERS.has(node.callee.name)) return;
        const chord = constantOf(node.arguments[1]) ?? node.arguments[1];
        if (chord?.type === "Literal" || chord?.type === "TemplateLiteral") {
          context.report({ node: node.arguments[1], messageId: "literalChord" });
        }
      },
    };
  },
};
