/** True for the SQLite text of a lock that outlived the busy timeout of Rust. */
export function databaseIsLocked(failure: string) {
  return /database (?:table )?is locked/.test(failure);
}
