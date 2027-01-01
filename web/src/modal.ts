/** Shows `dialog` as a modal until the returned function closes it. The caller
 *  takes it off the page, in `onCancel` for one. Closing it, rather than only
 *  removing it, is what makes the browser put focus back where it was. */
export function openModal(
  dialog: HTMLDialogElement,
  on: { busy(): boolean; onCancel(): void },
): () => void {
  let done = false;
  const cancel = (e: Event): void => {
    e.preventDefault();
    if (!on.busy()) on.onCancel();
  };
  // Chrome closes it on a second Escape in a row, with no cancel or with one
  // that can't be refused.
  const closed = (): void => {
    if (done || dialog.open) return;
    if (on.busy()) dialog.showModal();
    else on.onCancel();
  };
  dialog.addEventListener('cancel', cancel);
  dialog.addEventListener('close', closed);
  dialog.showModal();
  return () => {
    done = true;
    dialog.close();
  };
}

/** Focus the dialog's `autofocus` button if no control in it has focus, as when
 *  the one that had it is gone or disabled. */
export function keepFocus(dialog: HTMLDialogElement): void {
  const active = document.activeElement;
  if (active && active !== dialog && dialog.contains(active) && !active.matches(':disabled')) return;
  dialog.querySelector<HTMLElement>('[autofocus]:enabled')?.focus();
}
