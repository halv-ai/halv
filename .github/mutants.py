import sys
p='src/App.tsx'; t=open(p).read()
M={'opened':('return terminalLeftMessage(terminalOpeningRef.current[conversationId]) && (','return ('),
'text':('      Boolean(draftsByConversationRef.current.get(conversationId)?.trim()) ||\n      Boolean(draftAtt','      Boolean(draftAtt'),
'image':('      Boolean(draftAttachmentsByConversationRef.current.get(conversationId)?.length) ||\n      queuedRef','      queuedRef'),
'queue':('?.length) ||\n      queuedRef.current.some((item) => item.conversationId === conversationId)\n','?.length)\n'),
'focus':('=== key) {\n      focusVisibleTab();','=== key) {'),
'shortcut':('panel?.panes().length && hasUndeliveredMessage(tab.id)','panel?.panes().length === -1')}
a,b=M[sys.argv[1]]
assert t.count(a)==1,(sys.argv[1],t.count(a)); open(p,'w').write(t.replace(a,b))
