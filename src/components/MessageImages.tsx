import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { imageAttachmentDataUrl } from "../attachments";
import { useT } from "../i18n/runtime";
import type { ImageAttachment } from "../types";
import { AppDialogFrame } from "./AppDialogHost";

export function MessageImages({
  attachments,
  className,
}: {
  attachments: ImageAttachment[];
  className: string;
}) {
  const t = useT();
  const [enlarged, setEnlarged] = useState<ImageAttachment | null>(null);
  // WebKit does not focus a button on a click, so the dialog cannot take the
  // element to give the focus back to from document.activeElement.
  const openerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className={`flex flex-wrap gap-2 ${className}`}>
      {attachments.map((attachment) => (
        <button
          aria-label={t("Enlarge {name}", { name: attachment.name })}
          className="block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-surface-border/30 bg-surface-sunken"
          key={attachment.id}
          onClick={(event) => {
            openerRef.current = event.currentTarget;
            setEnlarged(attachment);
          }}
          title={attachment.name}
          type="button"
        >
          <img
            alt=""
            className="max-h-72 max-w-full object-contain"
            src={imageAttachmentDataUrl(attachment)}
          />
        </button>
      ))}
      {enlarged ? (
        <EnlargedImage
          attachment={enlarged}
          onClose={() => {
            // The focus goes back at once: in a later frame, a key could land
            // with no dialog and no focused control, and reach the app.
            openerRef.current?.focus();
            setEnlarged(null);
          }}
        />
      ) : null}
    </div>
  );
}

function EnlargedImage({
  attachment,
  onClose,
}: {
  attachment: ImageAttachment;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => closeRef.current?.focus(), []);

  return createPortal(
    // onClose gives the focus back at once. The frame's own restore runs a
    // frame later and would move the focus again after a key or a blur.
    <AppDialogFrame labelledBy={titleId} onDismiss={onClose} restoreFocus={false}>
      <div
        className="flex max-h-full max-w-full flex-col overflow-hidden rounded-xl border border-surface-border/35 bg-surface-panel shadow-2xl shadow-black/30"
        onKeyDown={(event) => {
          // Escape must not reach the app behind the dialog.
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === "Tab") {
            // Close is the only control of the dialog.
            event.preventDefault();
          }
        }}
        // A click on the image must leave the focus on Close.
        onMouseDown={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between gap-4 border-b border-surface-border/25 px-4 py-2">
          <h2
            className="min-w-0 truncate text-sm text-content-secondary"
            id={titleId}
            title={attachment.name}
          >
            {attachment.name}
          </h2>
          <button
            className="shrink-0 rounded-md border border-surface-border/35 px-2.5 py-1 text-xs text-content-secondary transition-colors hover:bg-surface-raised hover:text-content-primary"
            onClick={onClose}
            ref={closeRef}
            type="button"
          >
            {t("Close")}
          </button>
        </div>
        <img
          alt={attachment.name}
          className="mx-auto max-h-[calc(100vh-6rem)] max-w-full object-contain"
          data-enlarged-image
          src={imageAttachmentDataUrl(attachment)}
        />
      </div>
    </AppDialogFrame>,
    document.body,
  );
}
