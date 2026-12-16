/**
 * What somebody entered before the page's JavaScript arrived
 * (FORM-HYDRATION-003).
 *
 * The server's markup is editable while the scripts are still on their way.
 * React takes a field over without touching what is in it, and without telling
 * `onChange`: a field whose value lives in state keeps showing the typed text
 * while its state still holds the original, and the next render writes the
 * original back. The operator sees a filled-in form go empty when they touch
 * the following field.
 *
 * `readEarlyInput` is called in the commit that hydrates the page, before
 * anything can render again, and only reads. The function it returns is called
 * once that commit is over and makes each entry again as the edit it was: the
 * field is put back to what it was rendered with and the typed value entered
 * once more, now with React listening. One at a time, outside the commit, so
 * that React renders between two entries: a form that keeps several fields in
 * one object would otherwise build the second from a copy without the first.
 *
 * A field nobody changed is not touched.
 */

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** Input types that hold nothing a person typed, or whose value a script may not set. */
const NOT_TEXT = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'file']);

/**
 * Writes through the element's own class, past the setter React puts on each
 * field to notice programmatic changes. React then sees the event below as a
 * change somebody made, which it is.
 */
function writeUnseen(field: TextField, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
  setter?.call(field, value);
}

function enterText(field: TextField, typed: string): void {
  let caret: [number | null, number | null] | null = null;
  if (field.ownerDocument.activeElement === field && field.value === typed) {
    try {
      caret = [field.selectionStart, field.selectionEnd];
    } catch {
      // Number, date and e-mail fields have no caret to read.
    }
  }
  field.value = field.defaultValue;
  writeUnseen(field, typed);
  if (caret && caret[0] !== null) field.setSelectionRange(caret[0], caret[1]);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function choose(field: HTMLSelectElement, value: string): void {
  // A choice that depended on another one may no longer be on offer.
  if (!Array.from(field.options).some((option) => option.value === value)) return;
  field.value = value;
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

function tick(field: HTMLInputElement, checked: boolean): void {
  field.checked = !checked;
  field.click();
}

/** The entry to repeat for this field, or null when it is as it was rendered. */
function earlyEntry(field: TextField | HTMLSelectElement): (() => void) | null {
  if (field.disabled) return null;
  if (field.tagName === 'SELECT') {
    const select = field as HTMLSelectElement;
    const rendered = Array.from(select.options).find((option) => option.defaultSelected) ?? select.options[0];
    if (select.multiple || !rendered || select.selectedIndex === rendered.index) return null;
    const { value } = select;
    return () => choose(select, value);
  }
  if (field.type === 'checkbox' || field.type === 'radio') {
    const box = field as HTMLInputElement;
    const { checked } = box;
    // A radio that lost its mark is the other half of the one that gained it.
    if (checked === box.defaultChecked || (box.type === 'radio' && !checked)) return null;
    return () => tick(box, checked);
  }
  const text = field as TextField;
  if (NOT_TEXT.has(text.type) || text.readOnly || text.value === text.defaultValue) return null;
  const { value } = text;
  return () => enterText(text, value);
}

/** Reads every early entry under `root`; the answer makes them again. */
export function readEarlyInput(root: ParentNode): () => void {
  const entries = Array.from(root.querySelectorAll<TextField | HTMLSelectElement>('input, textarea, select'))
    .map((field) => ({ field, repeat: earlyEntry(field) }))
    .filter((entry) => entry.repeat !== null);
  return () => {
    for (const { field, repeat } of entries) {
      if (field.isConnected && !field.disabled) repeat?.();
    }
  };
}
