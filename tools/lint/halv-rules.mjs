// Local lint rules of Halv. They turn a mistake that review or QA rejected
// more than once into an error that names the fix.

const ACTIVATION_KEYS = new Set(["Enter", " ", "Spacebar"]);
const GUARDS = new Set(["ignoreHeldActivation", "handleDialogKey"]);

const isKeyMember = (node) =>
  node?.type === "MemberExpression" && !node.computed && node.property.type === "Identifier" && node.property.name === "key";

const MODIFIERS = new Set(["shiftKey", "ctrlKey", "altKey", "metaKey"]);

// Shift+Enter or Ctrl+Enter is a shortcut, not the press of a focused control.
const isModified = (node) =>
  node.parent?.type === "LogicalExpression" &&
  node.parent.operator === "&&" &&
  [node.parent.left, node.parent.right].some(
    (side) => side.type === "MemberExpression" && !side.computed && side.property.type === "Identifier" && MODIFIERS.has(side.property.name),
  );

const isActivationLiteral = (node) => node?.type === "Literal" && ACTIVATION_KEYS.has(node.value);

// A held Enter or Space is not a new press: the key that opened a dialog or
// moved the focus can still be down. The function that reads `event.key` for
// one of them must either use the guard of src/keyboardGuards.ts or look at
// `event.repeat` itself.
const heldActivationKey = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unguarded:
        "This handler acts on Enter or Space without ignoring a held key. Call `ignoreHeldActivation(event)` from src/keyboardGuards.ts first (a dialog form calls `handleDialogKey(event, onCancel)`, which also closes on Escape), or check `event.repeat`.",
    },
  },
  create(context) {
    const frames = [];
    const enter = (node) => frames.push({ node, activation: null, guarded: false });
    const leave = () => {
      const frame = frames.pop();
      if (frame?.activation && !frame.guarded) context.report({ node: frame.activation, messageId: "unguarded" });
    };
    const current = () => frames[frames.length - 1];
    const note = (node) => {
      const frame = current();
      if (frame && !frame.activation) frame.activation = node;
    };
    return {
      FunctionDeclaration: enter,
      FunctionExpression: enter,
      ArrowFunctionExpression: enter,
      "FunctionDeclaration:exit": leave,
      "FunctionExpression:exit": leave,
      "ArrowFunctionExpression:exit": leave,
      BinaryExpression(node) {
        if (!["===", "!==", "==", "!="].includes(node.operator)) return;
        if ((isKeyMember(node.left) && isActivationLiteral(node.right)) || (isKeyMember(node.right) && isActivationLiteral(node.left))) {
          if (!isModified(node)) note(node);
        }
      },
      SwitchStatement(node) {
        if (!isKeyMember(node.discriminant)) return;
        for (const item of node.cases) if (isActivationLiteral(item.test)) return note(item);
      },
      MemberExpression(node) {
        if (!node.computed && node.property.type === "Identifier" && node.property.name === "repeat") {
          const frame = current();
          if (frame) frame.guarded = true;
        }
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && GUARDS.has(node.callee.name)) {
          const frame = current();
          if (frame) frame.guarded = true;
        }
      },
    };
  },
};

function isDialogPanel(opening) {
  const parent = opening.parent.parent;
  if (parent.type === "JSXElement" && parent.openingElement.name.name === "AppDialogFrame") return true;
  return opening.attributes.some((attr) => {
    if (attr.type !== "JSXAttribute" || attr.name.name !== "role") return false;
    const role = attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
    return role?.type === "Literal" && (role.value === "dialog" || role.value === "alertdialog");
  });
}

function resolveHandler(sourceCode, expression) {
  if (expression.type !== "Identifier") return expression;
  for (let scope = sourceCode.getScope(expression); scope; scope = scope.upper) {
    const binding = scope.set.get(expression.name);
    if (!binding) continue;
    const definition = binding.defs[0]?.node;
    return definition?.type === "VariableDeclarator" ? definition.init : definition;
  }
}

// A focused button can activate even when the panel only checks Escape or Tab.
const dialogKeyGuard = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unguarded: "Call `handleDialogKey(event, onCancel)` from src/keyboardGuards.ts first in the dialog's onKeyDown handler.",
    },
  },
  create(context) {
    const guarded = new Set();
    const handlers = [];
    return {
      JSXAttribute(node) {
        if (node.name.name !== "onKeyDown" || node.value?.type !== "JSXExpressionContainer") return;
        if (isDialogPanel(node.parent)) handlers.push(node);
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "handleDialogKey") {
          guarded.add(context.sourceCode.getScope(node).variableScope.block);
        }
      },
      "Program:exit"() {
        for (const node of handlers) {
          const handler = resolveHandler(context.sourceCode, node.value.expression);
          if (!guarded.has(handler)) context.report({ node, messageId: "unguarded" });
        }
      },
    };
  },
};

export default { rules: { "held-activation-key": heldActivationKey, "dialog-key-guard": dialogKeyGuard } };
