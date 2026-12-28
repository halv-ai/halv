// The composer or the queue can hold the only copy of a message. A sender that
// drops it before storage answers loses the message when storage refuses it.
// Only a callback of `holdForSend` or of the queue admission can drop it.

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const RECEIPTS = new Set(["holdForSend"]);
const ADMISSIONS = new Set(["createQueuedAdmission", "queuedAdmission"]);
const PLACE_ACTIONS = new Set(["clear", "discard", "giveBack"]);

// These calls exist only to drop a message that was sent.
const DROPS = new Set(["clearComposerDraftLocally", "consumeConversationDraft", "clearSent"]);
// These calls also empty a field for other reasons, so they count only next to a send.
const FIELD_SETTER = /^(?:set\w*Draft(?:State)?|setDraftAttachments(?:State)?|setReferenceIds|on\w*DraftChange|onReferencesChange|onAttachmentsChange)$/;

const SENDS = /^(?:sendMessage|sendRewoundDraft|sendToPane|sendIntoConversationTerminal|deliverTextToTerminal|sendSubagentMessage|submitToAgentTerminal|enqueueMessage|onSend\w*|onSteer|onQueue|handle(?:Send|Steer|Queue)\w*)$/;
const CHAT_SENDS = new Set(["send", "steer", "runShell"]);

const memberName = (node) =>
  node?.type === "MemberExpression" && !node.computed && node.property.type === "Identifier" ? node.property.name : null;

const calleeName = ({ callee }) => (callee.type === "Identifier" ? callee.name : memberName(callee));

const isEmpty = (node) =>
  (node?.type === "Literal" && node.value === "") || (node?.type === "ArrayExpression" && node.elements.length === 0);

const removesFromQueue = (node) => node?.type === "CallExpression" && memberName(node.callee) === "filter";

const isSend = (node) => {
  const { callee } = node;
  const name = calleeName(node);
  if (name === null) return false;
  // A new item in the queue is a send too.
  if (name === "replaceQueuedMessages") return node.arguments[0]?.type === "ArrayExpression";
  if (name === "current") return /^sendMessage\w*Ref$/.test(callee.object.name ?? "");
  if (CHAT_SENDS.has(name) && callee.type === "MemberExpression") return memberName(callee.object) === "chat";
  return SENDS.test(name);
};

const declaredName = (node) =>
  node.id?.name ?? (node.parent.type === "VariableDeclarator" && node.parent.id.type === "Identifier" ? node.parent.id.name : null);

// A component or a hook holds many handlers, so a send in one says nothing about another.
const isComponentOrHook = (node) => /^(?:[A-Z]|use[A-Z])/.test(declaredName(node) ?? "");

const enclosing = (node) => {
  const functions = [];
  for (let at = node.parent; at; at = at.parent) if (FUNCTIONS.has(at.type)) functions.push(at);
  return functions;
};

const isPlaceAction = (node) => {
  const property = node.parent;
  if (property.type !== "Property" || property.value !== node || !PLACE_ACTIONS.has(property.key.name)) return false;
  const call = property.parent.parent;
  return call.type === "CallExpression" && call.arguments[0] === property.parent && RECEIPTS.has(calleeName(call));
};

const isAdmissionArgument = (node) =>
  node.parent.type === "CallExpression" && node.parent.arguments.includes(node) && ADMISSIONS.has(calleeName(node.parent));

export const sendKeepsText = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      dropped:
        "This drops the text of a message before storage has it, so a refused send loses the message. Move it into `holdForSend({ clear, discard, giveBack })` from src/sendReceipt.ts, then end the receipt with `stored()` or `refused()`.",
    },
  },
  create(context) {
    const senders = new Set();
    const drops = [];

    // The callback can have a name: `const consume = () => …; createQueuedAdmission(…, consume)`.
    const isReceiptCallback = (node) => {
      if (isPlaceAction(node) || isAdmissionArgument(node)) return true;
      if (!declaredName(node)) return false;
      const [variable] = context.sourceCode.getDeclaredVariables(node.id ? node : node.parent);
      return variable.references.some(({ identifier }) => isPlaceAction(identifier) || isAdmissionArgument(identifier));
    };

    return {
      CallExpression(node) {
        const functions = enclosing(node);
        if (isSend(node)) {
          // Other handlers of a component or of a rendered list do not send because this one does.
          for (const fn of functions) {
            if (isComponentOrHook(fn)) break;
            senders.add(fn);
            if (fn.parent.type === "JSXExpressionContainer") break;
          }
        }
        const name = calleeName(node);
        const [value] = node.arguments;
        const always = DROPS.has(name);
        const nextToSend = (name !== null && FIELD_SETTER.test(name) && isEmpty(value)) ||
          (name === "replaceQueuedMessages" && removesFromQueue(value));
        if (always || nextToSend) drops.push({ node, functions, always });
      },
      "Program:exit"() {
        for (const { node, functions, always } of drops) {
          if (functions.some(isReceiptCallback)) continue;
          if (always || functions.some((fn) => senders.has(fn))) context.report({ node, messageId: "dropped" });
        }
      },
    };
  },
};
