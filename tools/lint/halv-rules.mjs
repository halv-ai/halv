import { sendKeepsText } from "./send-keeps-text-rule.mjs";

// Local lint rules of Halv. They turn a mistake that review or QA rejected
// more than once into an error that names the fix.

import { shortcutResolver } from "./shortcut-resolver-rule.mjs";
import { staleAsyncResult } from "./stale-async-result-rule.mjs";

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

const CONTROLS = new Set(["a", "button", "input", "option", "select", "summary", "textarea"]);

function hasDialogRole(opening) {
  return opening.attributes.some((attr) => {
    if (attr.type !== "JSXAttribute" || attr.name.name !== "role") return false;
    const role = attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
    return role?.type === "Literal" && (role.value === "dialog" || role.value === "alertdialog");
  });
}

function isDialogPanel(opening) {
  if (hasDialogRole(opening)) return true;
  const parent = opening.parent.parent;
  if (parent?.type !== "JSXElement") return false;
  if (parent.openingElement.name.name === "AppDialogFrame") return true;
  // A hand-built dialog puts the role on the backdrop and the keys on its
  // panel; a control's own key handler inside it is not the panel's.
  const name = opening.name;
  return hasDialogRole(parent.openingElement) && name.type === "JSXIdentifier" && /^[a-z]/.test(name.name) && !CONTROLS.has(name.name);
}

const isGuardCall = (node) =>
  node?.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "handleDialogKey";

const isBareReturn = (node) =>
  node.type === "ReturnStatement" || (node.type === "BlockStatement" && node.body.length === 1 && node.body[0].type === "ReturnStatement");

// The guard is the whole handler, or `if (handleDialogKey(...)) return;` opens it.
function startsWithGuard(handler) {
  if (!handler || !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(handler.type)) return false;
  if (handler.body.type !== "BlockStatement") return isGuardCall(handler.body);
  const [first, ...rest] = handler.body.body;
  if (first?.type === "ExpressionStatement") return rest.length === 0 && isGuardCall(first.expression);
  return first?.type === "IfStatement" && !first.alternate && isGuardCall(first.test) && isBareReturn(first.consequent);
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

// The name a function is declared under, as in `function Name` or `const Name = () =>`.
const functionName = (node) =>
  node.id?.name ?? (node.parent?.type === "VariableDeclarator" && node.parent.id.type === "Identifier" ? node.parent.id.name : null);

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);

const isEscapeCheck = (node) =>
  (node.type === "BinaryExpression" &&
    ["===", "!==", "==", "!="].includes(node.operator) &&
    ((isKeyMember(node.left) && node.right.type === "Literal" && node.right.value === "Escape") ||
      (isKeyMember(node.right) && node.left.type === "Literal" && node.left.value === "Escape"))) ||
  (node.type === "SwitchCase" && node.test?.type === "Literal" && node.test.value === "Escape" && isKeyMember(node.parent.discriminant));

const isKeydownListener = (node) =>
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.property.name === "addEventListener" &&
  node.arguments[0]?.type === "Literal" &&
  node.arguments[0].value === "keydown" &&
  node.arguments[1] !== undefined;

// The component is the dialog: what it returns is the dialog, or a backdrop
// around it, also through `createPortal(dialog, target)`. A menu or popover
// elsewhere in a component is not.
function returnsDialog(returned) {
  const callee = returned?.type === "CallExpression" ? returned.callee : null;
  const portal =
    (callee?.type === "Identifier" && callee.name === "createPortal") ||
    (callee?.type === "MemberExpression" && !callee.computed && callee.property.name === "createPortal");
  const root = portal ? returned.arguments[0] : returned;
  if (root?.type !== "JSXElement") return false;
  if (hasDialogRole(root.openingElement) || root.openingElement.name.name === "AppDialogFrame") return true;
  return root.children.some((child) => child.type === "JSXElement" && hasDialogRole(child.openingElement));
}

// A focused button can activate even when the panel only checks Escape or Tab.
// A dialog that closes on Escape from a document or window listener has the
// same gap, so its listener takes the same guard.
const dialogKeyGuard = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unguarded: "Call `handleDialogKey(event, onCancel)` from src/keyboardGuards.ts first in the dialog's onKeyDown handler.",
      unguardedListener:
        "This keydown listener closes a dialog on Escape, but a held Enter or Space still reaches its focused button. Open the listener with `handleDialogKey(event, onCancel)` from src/keyboardGuards.ts (put a condition such as a busy state inside onCancel).",
    },
  },
  create(context) {
    const dialogComponents = new Set();
    const hooks = new Set();
    const rendered = [];
    const listeners = [];
    const escapeHandlers = new Set();
    const enclosing = (node) => context.sourceCode.getAncestors(node).filter((ancestor) => FUNCTIONS.has(ancestor.type));
    const enterFunction = (node) => {
      if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement" && returnsDialog(node.body)) {
        dialogComponents.add(node);
      }
      if (/^use[A-Z]/.test(functionName(node) ?? "") && enclosing(node).length === 0) hooks.add(node);
    };
    return {
      FunctionDeclaration: enterFunction,
      FunctionExpression: enterFunction,
      ArrowFunctionExpression: enterFunction,
      ReturnStatement(node) {
        const component = enclosing(node).at(-1);
        if (component && returnsDialog(node.argument)) dialogComponents.add(component);
      },
      JSXOpeningElement(node) {
        const outer = enclosing(node)[0];
        if (outer && node.name.type === "JSXIdentifier" && /^[A-Z]/.test(node.name.name)) {
          rendered.push({ name: node.name.name, component: outer });
        }
      },
      JSXAttribute(node) {
        if (node.name.name !== "onKeyDown" || node.value?.type !== "JSXExpressionContainer") return;
        if (!isDialogPanel(node.parent)) return;
        const handler = resolveHandler(context.sourceCode, node.value.expression);
        if (!startsWithGuard(handler)) context.report({ node, messageId: "unguarded" });
      },
      CallExpression(node) {
        if (isKeydownListener(node)) listeners.push(node);
      },
      "BinaryExpression, SwitchCase"(node) {
        if (!isEscapeCheck(node)) return;
        const handler = enclosing(node).at(-1);
        if (handler) escapeHandlers.add(handler);
      },
      "Program:exit"() {
        // The keys of a dialog can live outside it: in the component that
        // renders it, or in a hook of its file that opens and closes it.
        const owners = new Set(dialogComponents);
        const dialogNames = new Set([...dialogComponents].map(functionName).filter(Boolean));
        for (const { name, component } of rendered) if (dialogNames.has(name)) owners.add(component);
        if (dialogNames.size > 0) for (const hook of hooks) owners.add(hook);
        for (const node of listeners) {
          if (!enclosing(node).some((fn) => owners.has(fn))) continue;
          const handler = resolveHandler(context.sourceCode, node.arguments[1]);
          if (escapeHandlers.has(handler) && !startsWithGuard(handler)) {
            context.report({ node: node.arguments[1], messageId: "unguardedListener" });
          }
        }
      },
    };
  },
};

export default {
  rules: {
    "held-activation-key": heldActivationKey,
    "dialog-key-guard": dialogKeyGuard,
    "shortcut-resolver": shortcutResolver,
    "send-keeps-text": sendKeepsText,
    "stale-async-result": staleAsyncResult,
  },
};
