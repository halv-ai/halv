// Which chord a component acts on comes from one table (src/shortcuts.ts). A
// component that compares a key with a modifier itself does not follow a
// remapped or reserved shortcut. The rule collects what must be true at each
// condition, so nested checks and early returns count too. Each side of an
// `||` counts on its own. A modifier that must be up, a plain Enter, arrow or
// Escape, and a Shift that only picks the direction of a plain key are fine.
// It reads one file: a helper from another file is not followed.

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const MODIFIERS = new Set(["shiftKey", "ctrlKey", "altKey", "metaKey"]);
// Other objects have a `key` or a `code` too. Only events have a `keyCode`.
const NAMED_KEY_FIELDS = new Set(["key", "code"]);
const KEY_FIELDS = new Set([...NAMED_KEY_FIELDS, "keyCode"]);
const EVENT_NAME = /^(?:e|ev|evt|event)$|Event$/;
const EVENT_TYPE = /Keyboard\w*Event/;
const CASE_CALLS = new Set(["toLowerCase", "toUpperCase"]);
const LIST_CALLS = new Set(["includes", "has", "test"]);
const PART_CALLS = new Set(["startsWith", "endsWith"]);
const STATE_CALLS = new Set(["getModifierState"]);
const MATCHERS = new Set(["shortcutMatchesEvent", "shortcutDigitForEvent"]);
const EXITS = new Set(["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);
const FLIPPED = { "&&": "||", "||": "&&" };
// Holding a modifier down is not a chord.
const MODIFIER_NAME = /^(?:Shift|Control|Alt|Meta)/;
// The `keyCode` of Shift, Ctrl, Alt and Meta, and 229 for IME composition.
const NO_CHORD_CODES = new Set([16, 17, 18, 91, 92, 93, 224, 229]);

// A condition is a list of alternatives, one for each way to make it true.
// Alternatives with the same kinds of facts merge, so the list stays short.
const merged = (alternatives) => {
  const kinds = new Map();
  for (const { keys, modifiers } of alternatives) {
    const kind = `${keys.length > 0} ${modifiers.length > 0}`;
    const same = kinds.get(kind) ?? { keys: [], modifiers: [] };
    kinds.set(kind, {
      keys: [...new Set([...same.keys, ...keys])],
      modifiers: [...new Set([...same.modifiers, ...modifiers])],
    });
  }
  return [...kinds.values()];
};

const NOTHING = [{ keys: [], modifiers: [] }];
const keyDown = (node) => [{ keys: [node], modifiers: [] }];
const modifierDown = (node) => [{ keys: [], modifiers: [node] }];

const both = (left, right) =>
  merged(
    left.flatMap((first) =>
      right.map((second) => ({
        keys: [...first.keys, ...second.keys],
        modifiers: [...first.modifiers, ...second.modifiers],
      })),
    ),
  );
const either = (left, right) => merged([...left, ...right]);

// What every alternative needs is certain.
const certain = (alternatives) => {
  const every = (field) =>
    alternatives.every((facts) => facts[field].length > 0) ? alternatives.flatMap((facts) => facts[field]) : [];
  return [{ keys: every("keys"), modifiers: every("modifiers") }];
};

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

    const hasEventType = (node) =>
      Boolean(node?.typeAnnotation) && EVENT_TYPE.test(context.sourceCode.getText(node.typeAnnotation));
    const readsModifier = (definition) =>
      context.sourceCode
        .getDeclaredVariables(definition.node)
        .find((variable) => variable.defs.includes(definition))
        ?.references.some(({ identifier }) => identifier.parent.object === identifier && isMember(identifier.parent, MODIFIERS)) ??
      false;
    const isEvent = (node) => {
      switch (node?.type) {
        case "ChainExpression":
        case "TSNonNullExpression":
          return isEvent(node.expression);
        case "TSAsExpression":
          return hasEventType(node) || isEvent(node.expression);
        case "MemberExpression":
          return !node.computed && EVENT_NAME.test(node.property.name);
        case "Identifier": {
          if (EVENT_NAME.test(node.name)) return true;
          const definition = definitionOf(node);
          if (!definition) return false;
          return hasEventType(definition.name) || readsModifier(definition) || isEvent(constantOf(node));
        }
        default:
          return false;
      }
    };
    // The field of `const { key: name } = event` or `({ key }) => ...`.
    const destructuredField = (node) => {
      const name = definitionOf(node)?.name;
      const property = name?.parent?.type === "AssignmentPattern" ? name.parent.parent : name?.parent;
      if (property?.type !== "Property" || property.parent.type !== "ObjectPattern" || property.key.type !== "Identifier") {
        return null;
      }
      const pattern = property.parent;
      const field = property.key.name;
      const fromEvent =
        !NAMED_KEY_FIELDS.has(field) ||
        hasEventType(pattern) ||
        pattern.properties.some((other) => MODIFIERS.has(other.key?.name)) ||
        (pattern.parent.type === "VariableDeclarator" && isEvent(pattern.parent.init));
      return fromEvent ? field : null;
    };

    const readsKey = (node) => {
      if (node?.type === "ChainExpression") return readsKey(node.expression);
      if (node?.type === "CallExpression" && isMember(node.callee, CASE_CALLS)) return readsKey(node.callee.object);
      if (isMember(node, KEY_FIELDS)) return !NAMED_KEY_FIELDS.has(node.property.name) || isEvent(node.object);
      const constant = constantOf(node);
      return constant ? readsKey(constant) : KEY_FIELDS.has(destructuredField(node));
    };
    const isKeyName = (node) => {
      const value = constantOf(node) ?? node;
      if (value?.type !== "Literal") return false;
      if (typeof value.value === "number") return !NO_CHORD_CODES.has(value.value);
      return typeof value.value === "string" && !MODIFIER_NAME.test(value.value);
    };
    const testsKeyList = (node) => {
      if (node.callee.type === "Identifier") return node.callee.name === "isTabKey";
      if (isMember(node.callee, PART_CALLS)) return readsKey(node.callee.object) && isKeyName(node.arguments[0]);
      if (!isMember(node.callee, LIST_CALLS) || !readsKey(node.arguments[0])) return false;
      const list = constantOf(node.callee.object) ?? node.callee.object;
      const items = list.type === "NewExpression" ? list.arguments[0] : list;
      return items?.type !== "ArrayExpression" || items.elements.some(isKeyName);
    };

    // What a helper of this file returns, when it only returns one value.
    const returnedBy = (callee) => {
      const definition = definitionOf(callee);
      const helper = definition?.type === "FunctionName" ? definition.node : constantOf(callee);
      if (!FUNCTIONS.has(helper?.type)) return null;
      if (helper.body.type !== "BlockStatement") return helper.body;
      const last = helper.body.body.at(-1);
      const simple = helper.body.body.slice(0, -1).every((statement) => statement.type === "VariableDeclaration");
      return simple && last?.type === "ReturnStatement" ? last.argument : null;
    };
    const following = new Set();
    const knownFromHelper = (callee, truth) => {
      const value = returnedBy(callee);
      if (!value || following.has(value)) return NOTHING;
      following.add(value);
      const facts = known(value, truth);
      following.delete(value);
      return facts;
    };

    const knownFromEquality = (node, truth) => {
      if (!EQUALITY.has(node.operator)) return NOTHING;
      const equal = node.operator.startsWith("=") === truth;
      for (const [side, other] of [[node.left, node.right], [node.right, node.left]]) {
        if (other.type === "Literal" && typeof other.value === "boolean") return known(side, other.value === equal);
        if (equal && readsKey(side) && isKeyName(other)) return keyDown(node);
      }
      return NOTHING;
    };

    // The keys and modifiers that can be down when `node` is `truth`.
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
          if (truth && testsKeyList(node)) return keyDown(node);
          if (truth && isMember(node.callee, STATE_CALLS)) return modifierDown(node);
          return knownFromHelper(node.callee, truth);
        case "Identifier": {
          const constant = constantOf(node);
          if (constant) return known(constant, truth);
          return truth && MODIFIERS.has(destructuredField(node)) ? modifierDown(node) : NOTHING;
        }
        case "MemberExpression":
          return truth && isMember(node, MODIFIERS) ? modifierDown(node) : NOTHING;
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
          if (child !== parent.test) facts = both(facts, certain(known(parent.test, child === parent.consequent)));
        } else if (parent.type === "LogicalExpression" && child === parent.right && parent.operator !== "??") {
          facts = both(facts, certain(known(parent.left, parent.operator === "&&")));
        } else if (parent.type === "SwitchCase" && child !== parent.test) {
          if (readsKey(parent.parent.discriminant) && isKeyName(parent.test)) facts = both(facts, keyDown(parent.test));
        }
        const statements = statementsOf(parent);
        for (const earlier of statements.slice(0, Math.max(statements.indexOf(child), 0))) {
          if (earlier.type === "IfStatement" && exits(earlier.consequent)) facts = both(facts, certain(known(earlier.test, false)));
        }
        child = parent;
      }
      return facts;
    };

    const isShift = (node) =>
      isMember(node, new Set(["shiftKey"])) || (node.type === "Identifier" && destructuredField(node) === "shiftKey");
    const modifiersIn = (alternatives) => alternatives.flatMap(({ modifiers }) => modifiers);

    const report = (alternatives) => {
      const keys = alternatives.filter(({ modifiers }) => modifiers.length > 0).flatMap((chord) => chord.keys);
      if (keys.length === 0 || keys.some((key) => reported.has(key))) return;
      for (const key of keys) reported.add(key);
      context.report({ node: keys[0], messageId: "ownRule" });
    };
    const check = (node, truth = true) => {
      const own = known(node, truth).filter(({ keys, modifiers }) => keys.length > 0 || modifiers.length > 0);
      if (own.length > 0) report(both(own, reached(node)));
    };

    return {
      IfStatement(node) {
        // `if (event.shiftKey) return;` lets the chord pass.
        const letsShiftPass = onlyExits(node.consequent) && modifiersIn(known(node.test, true)).every(isShift);
        if (!letsShiftPass) check(node.test);
        if (exits(node.consequent)) check(node.test, false);
      },
      ConditionalExpression(node) {
        const facts = known(node.test, true);
        const picksDirection = facts.every(({ keys }) => keys.length === 0) && modifiersIn(facts).every(isShift);
        if (!picksDirection) check(node.test);
      },
      LogicalExpression(node) {
        // The statement around it checks the whole condition.
        if (!["LogicalExpression", "IfStatement", "ConditionalExpression"].includes(node.parent.type)) check(node);
      },
      SwitchStatement(node) {
        const keys = node.cases.map(({ test }) => test).filter(isKeyName);
        if (keys.length > 0 && readsKey(node.discriminant)) report(both([{ keys, modifiers: [] }], reached(node)));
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
