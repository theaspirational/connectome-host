import { createEffect, on, onCleanup, onMount, type JSX } from 'solid-js';
import { keepFocus, openModal } from './modal';

/** The page's modal dialog. The browser's own `<dialog>` keeps focus inside,
 *  tells a screen reader that it's a dialog, and closes on Escape, which is
 *  always `onCancel`. Put `autofocus` on the button that changes nothing. */
export function Dialog(props: {
  /** The id of the element that names it. */
  labelledBy: string;
  onCancel(): void;
  /** An action is running: neither Escape nor the backdrop cancels. */
  busy?: boolean;
  /** Changes when the dialog's buttons are replaced, so that focus stays in it. */
  step?: unknown;
  /** False when a click beside the dialog does nothing. */
  backdropCancels?: boolean;
  class?: string;
  children: JSX.Element;
}) {
  let dialog!: HTMLDialogElement;
  onMount(() => {
    onCleanup(openModal(dialog, { busy: () => props.busy === true, onCancel: () => props.onCancel() }));
  });
  createEffect(on(() => [props.busy, props.step], () => keepFocus(dialog), { defer: true }));
  return (
    <dialog
      ref={dialog}
      aria-labelledby={props.labelledBy}
      closedby={props.busy ? 'none' : 'closerequest'}
      class={`fixed inset-0 w-full h-full max-w-none max-h-none flex items-center justify-center text-inherit backdrop-blur-sm backdrop:bg-transparent ${props.class ?? 'bg-black/60'}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && props.backdropCancels !== false && !props.busy) props.onCancel();
      }}
      // A held Enter would press the button that focus has just moved to.
      onKeyDown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
    >
      {props.children}
    </dialog>
  );
}
