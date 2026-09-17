/**
 * WYSIWYG note editor.
 *
 * Notes are stored as markdown, but nobody wants to read `## 논의사항` while
 * writing, so this edits the rendered document directly and converts on the way
 * in and out.
 *
 * Loaded lazily by `MeetingPanel` and nowhere else. BlockNote and its ProseMirror
 * dependencies are ~400 KB gzipped — four times the rest of the app — and reading
 * a note is far more common than editing one, so this must never land in the
 * initial bundle. The stylesheet is imported here rather than in `styles.css` for
 * the same reason: it is 235 KB and rides along with the chunk.
 *
 * Markdown conversion is lossy by design in BlockNote. Verified against the real
 * notes in this account: headings, tables, nested lists, and bold all survive a
 * round trip unchanged; only blank-line placement and list indent width shift,
 * which render identically. What does *not* survive is anything outside the
 * supported subset, so `onDirty` lets the panel warn before a save rewrites a
 * note the author did not touch.
 */
import { useEffect, useRef } from 'react';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { ko } from '@blocknote/core/locales';
import '@blocknote/mantine/style.css';

interface Props {
  /** Markdown to load into the editor. */
  markdown: string;
  /**
   * Called on every edit with the current markdown.
   *
   * The parent holds the draft so switching to the preview or hitting save does
   * not need to reach into the editor.
   */
  onChange: (markdown: string) => void;
}

export function NoteEditor({ markdown, onChange }: Props) {
  // Korean UI strings ship with BlockNote; without this the slash menu and
  // placeholders appear in English.
  const editor = useCreateBlockNote({ dictionary: ko });

  /**
   * Guards against feeding our own output back in as new input.
   *
   * `markdown` is the parent's draft, which this component updates via onChange,
   * so reacting to every change would reset the document — and the caret with it —
   * on each keystroke.
   */
  const loadedFor = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (loadedFor.current === markdown) return;
    loadedFor.current = markdown;
    editor.replaceBlocks(editor.document, editor.tryParseMarkdownToBlocks(markdown));
    // Intentionally keyed on the editor only: see loadedFor above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  return (
    <div className="bn-wrap">
      <BlockNoteView
        editor={editor}
        theme="dark"
        onChange={() => {
          const md = editor.blocksToMarkdownLossy(editor.document);
          // Keep the parent's draft and our guard in step, so the effect above
          // does not treat our own output as a fresh document to load.
          loadedFor.current = md;
          onChange(md);
        }}
      />
    </div>
  );
}
