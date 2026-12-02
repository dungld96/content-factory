import type { LibraryFolderDto } from '@acf/contracts';

import type { Translate } from '@/lib/i18n';

/**
 * The name shown for a library folder (P6). The system folder is labelled in the UI language
 * ("Chưa phân loại" / "Uncategorized"), never by its stored name.
 */
export function folderLabel(
  t: Translate,
  folder: Pick<LibraryFolderDto, 'name' | 'systemKey'>,
): string {
  return folder.systemKey === 'uncategorized' ? t('library.folder.uncategorized') : folder.name;
}
