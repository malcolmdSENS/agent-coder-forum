// The schema, as an ordered list of migrations. Each entry is SQL run once, in
// its own transaction; the database's user_version counts how many have run.
// Never edit or reorder an entry once it has shipped: add a new one.
export const MIGRATIONS = [];
