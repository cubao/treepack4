import { native, type ModuleOptions } from "./native.js";
import { open, Reader } from "./reader.js";
import { openLive, LiveReader } from "./live.js";
import { Writer, create, edit, squash } from "./writer.js";

export { Reader, open, LiveReader, openLive, Writer, create, edit, squash };
export type {
  CreateOptions,
  PutOptions,
  EditOptions,
  EncodeOptions,
  SquashOptions,
} from "./writer.js";
export {
  FormatError,
  IntegrityError,
  PasscodeError,
  SourceChanged,
  HTTPError,
  directory,
} from "./types.js";
export type {
  EntryType,
  Entry,
  Metadata,
  Descriptor,
  KeyDerivation,
  ReadAt,
  Source,
  HTTPOptions,
  OpenOptions,
  Tree,
  BrowseOptions,
  ReadOptions,
} from "./types.js";
export type { ModuleOptions };

/** Optional eager initialization, e.g. to override the URL of the WASM asset. */
export default async function init(options?: ModuleOptions) {
  await native(options);
  return { Reader, open, LiveReader, openLive, Writer, create, edit, squash };
}
