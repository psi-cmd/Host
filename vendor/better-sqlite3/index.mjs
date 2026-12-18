// The part of the better-sqlite3 API that camoufox-js uses (new Database(path),
// prepare(sql).all/get/run, exec, close), on Node's built-in SQLite. The
// override in package.json installs this in place of better-sqlite3, whose
// lockfile entry makes npm compile it from source on machines without
// Python and the C++ build tools.
import { DatabaseSync } from "node:sqlite";

class Statement {
  #statement;
  constructor(statement) {
    this.#statement = statement;
  }
  all(...params) {
    return this.#statement.all(...params);
  }
  get(...params) {
    return this.#statement.get(...params);
  }
  run(...params) {
    return this.#statement.run(...params);
  }
}

export default class Database {
  #db;
  constructor(filename, options = {}) {
    this.#db = new DatabaseSync(String(filename), { readOnly: options.readonly === true });
    this.name = String(filename);
    this.readonly = options.readonly === true;
  }
  get open() {
    return this.#db.isOpen;
  }
  prepare(sql) {
    return new Statement(this.#db.prepare(sql));
  }
  exec(sql) {
    this.#db.exec(sql);
    return this;
  }
  close() {
    this.#db.close();
    return this;
  }
}
