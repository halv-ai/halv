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

export default { rules: { "held-activation-key": heldActivationKey } };
