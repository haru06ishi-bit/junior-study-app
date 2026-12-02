(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnswerHistory = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const databaseName = 'junior-study-answer-history';
  const storeName = 'attempts';
  const answerKinds = ['choice', 'multi', 'reorder', 'fill', 'word', 'text', 'skip'];
  const csvColumns = [
    'id', 'presentationId', 'questionId', 'questionVersion', 'at', 'subject',
    'grades', 'grade', 'unit', 'difficulty', 'type', 'answer.kind',
    'answer.values', 'answer.indices', 'correct', 'elapsedMs', 'hints',
    'choicesShown', 'dontKnow', 'selfJudged', 'attemptKind', 'phase', 'mode'
  ];
  let opening;

  function requireField(condition, field) {
    if (!condition) throw new TypeError(`Invalid answer history field: ${field}`);
  }

  function record(value, field) {
    requireField(value !== null && typeof value === 'object' && !Array.isArray(value), field);
    return value;
  }

  function string(value, field, max, required = false) {
    requireField(typeof value === 'string' && value.length <= max && (!required || value.trim()), field);
    return value;
  }

  function integer(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
    requireField(Number.isSafeInteger(value) && value >= min && value <= max, field);
    return value;
  }

  function boolean(value, field) {
    requireField(typeof value === 'boolean', field);
    return value;
  }

  function oneOf(value, choices, field) {
    requireField(choices.includes(value), field);
    return value;
  }

  function list(value, field, max, normalize) {
    requireField(Array.isArray(value) && value.length <= max, field);
    return Array.from(value, item => normalize(item, field));
  }

  function timestamp(value) {
    requireField(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value), 'at');
    const date = new Date(value);
    requireField(Number.isFinite(date.getTime()), 'at');
    const canonical = date.toISOString();
    requireField(value === canonical || value === canonical.replace('.000Z', 'Z'), 'at');
    return canonical;
  }

  function normalizeRow(value) {
    const row = record(value, 'attempt');
    const answer = record(row.answer, 'answer');
    return {
      id: string(row.id, 'id', 512, true),
      presentationId: string(row.presentationId, 'presentationId', 512, true),
      questionId: string(row.questionId, 'questionId', 512, true),
      questionVersion: string(row.questionVersion, 'questionVersion', 256, true),
      at: timestamp(row.at),
      subject: string(row.subject, 'subject', 128),
      grades: list(row.grades, 'grades', 3, (grade, field) => integer(grade, field, 1, 3)),
      grade: row.grade === null ? null : integer(row.grade, 'grade', 1, 3),
      unit: string(row.unit, 'unit', 256),
      difficulty: integer(row.difficulty, 'difficulty', 1, 3),
      type: string(row.type, 'type', 128),
      answer: {
        kind: oneOf(answer.kind, answerKinds, 'answer.kind'),
        values: list(answer.values, 'answer.values', 128, (item, field) => string(item, field, 4000)),
        indices: list(answer.indices, 'answer.indices', 128, integer)
      },
      correct: row.correct === null && row.phase === 'intermediate' ? null : boolean(row.correct, 'correct'),
      elapsedMs: integer(row.elapsedMs, 'elapsedMs'),
      hints: integer(row.hints, 'hints'),
      choicesShown: boolean(row.choicesShown, 'choicesShown'),
      dontKnow: boolean(row.dontKnow, 'dontKnow'),
      selfJudged: boolean(row.selfJudged, 'selfJudged'),
      attemptKind: oneOf(row.attemptKind, ['initial', 'retry'], 'attemptKind'),
      phase: oneOf(row.phase, ['intermediate', 'final'], 'phase'),
      mode: string(row.mode, 'mode', 128, true)
    };
  }

  function validate(rows) {
    requireField(Array.isArray(rows), 'attempts');
    return Array.from(rows, normalizeRow);
  }

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = root.indexedDB.open(databaseName, 2);
        let blocked = false;
        request.onupgradeneeded = () => {
          const database = request.result;
          const store = database.objectStoreNames.contains(storeName)
            ? request.transaction.objectStore(storeName)
            : database.createObjectStore(storeName, {keyPath: 'id'});
          if (!store.indexNames.contains('at')) store.createIndex('at', 'at');
          if (!store.indexNames.contains('questionId')) store.createIndex('questionId', 'questionId');
          store.createIndex('subjectUnit', ['subject', 'unit']);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
          blocked = true;
          reject(new Error('Answer history database is blocked by another tab.'));
        };
        request.onsuccess = () => {
          const database = request.result;
          if (blocked) {
            database.close();
            return;
          }
          database.onversionchange = () => {
            database.close();
            opening = null;
          };
          database.onclose = () => { opening = null; };
          resolve(database);
        };
      }).catch(error => {
        opening = null;
        throw error;
      });
    }
    return opening;
  }

  async function transact(mode, work) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode, {durability: mode === 'readwrite' ? 'strict' : 'default'});
      let result;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error || new Error('Answer history transaction was aborted.'));
      try {
        work(transaction.objectStore(storeName), value => { result = value; });
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  }

  async function merge(rows) {
    const attempts = validate(rows);
    return transact('readwrite', (store, complete) => {
      let inserted = 0;
      complete(inserted);
      for (const row of attempts) {
        const request = store.add(row);
        request.onsuccess = () => complete(++inserted);
        request.onerror = event => {
          if (request.error.name === 'ConstraintError') event.preventDefault();
        };
      }
    });
  }

  async function append(row) {
    const attempt = normalizeRow(row);
    return transact('readwrite', (store, complete) => {
      complete(null);
      function insert() {
        const request = store.add(attempt);
        request.onsuccess = () => complete(attempt);
        request.onerror = event => {
          if (request.error.name === 'ConstraintError') event.preventDefault();
        };
      }
      if (attempt.attemptKind === 'retry') {
        insert();
        return;
      }
      const request = store.index('questionId').openCursor(attempt.questionId);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          insert();
        } else if (cursor.value.presentationId !== attempt.presentationId || cursor.value.attemptKind === 'retry') {
          attempt.attemptKind = 'retry';
          insert();
        } else {
          cursor.continue();
        }
      };
    });
  }

  function all() {
    return transact('readonly', (store, complete) => {
      const request = store.index('at').getAll();
      request.onsuccess = () => complete(request.result);
    });
  }

  async function recent(limit = 600) {
    integer(limit, 'limit');
    if (limit === 0) return [];
    return transact('readonly', (store, complete) => {
      const rows = [];
      const request = store.index('at').openCursor(null, 'prev');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          complete(rows.reverse());
          return;
        }
        rows.push(cursor.value);
        if (rows.length === limit) complete(rows.reverse());
        else cursor.continue();
      };
    });
  }

  function coveredUnits(subject) {
    return transact('readonly', (store, complete) => {
      const rows = [];
      const range = root.IDBKeyRange.bound([subject], [subject, []], false, true);
      const request = store.index('subjectUnit').openKeyCursor(range, 'nextunique');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          complete(rows);
          return;
        }
        rows.push(cursor.key[1]);
        cursor.continue();
      };
    });
  }

  function count() {
    return transact('readonly', (store, complete) => {
      const request = store.count();
      request.onsuccess = () => complete(request.result);
    });
  }

  function csvCell(value) {
    const content = Array.isArray(value) ? JSON.stringify(value) : String(value ?? '');
    const safe = /^[\s\x00-\x1f]*[=+\-@＝＋－＠]|^[\t\r\n]/.test(content) ? `'${content}` : content;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  function csv(rows) {
    const lines = validate(rows).map(row => csvColumns.map(column => {
      const key = column.startsWith('answer.') ? column.slice('answer.'.length) : null;
      return csvCell(key ? row.answer[key] : row[column]);
    }).join(','));
    return [csvColumns.join(','), ...lines].join('\r\n') + '\r\n';
  }

  function json(rows) {
    return JSON.stringify({schemaVersion: 1, attempts: validate(rows)});
  }

  return {append, all, recent, count, coveredUnits, merge, validate, csv, json};
});
