import { encodePathForUrl, isPageFile, relativePath } from './paths';

// A file link stays editable text. Keep its vault path separate from the note-relative href,
// which goes stale when the note or a folder containing the file moves.
export interface WikiFile {
  fileId: string;
  dir: string;
  href: string;
  target: string;
  alias: string | null;
}

export function validWikiFileId(path: string): boolean {
  return (
    !isPageFile(path) &&
    !/[\\:?#]/.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

export function wikiFileOf(attrs: Record<string, unknown> | undefined): WikiFile | null {
  const file = attrs?.wikiFile as WikiFile | undefined;
  // Updating a link in the editor merges attributes. An edited destination wins.
  return file &&
    file.href === attrs?.href &&
    typeof file.fileId === 'string' &&
    validWikiFileId(file.fileId) &&
    typeof file.target === 'string'
    ? file
    : null;
}

export function wikiFileHref(dir: string, fileId: string): string {
  const href = encodePathForUrl(relativePath(dir, fileId));
  return href.startsWith('../') ? href : './' + href;
}
