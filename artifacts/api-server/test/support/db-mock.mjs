// Stand-in for @workspace/db. The import route reaches the database only after
// XLSX.read returns, so these tests record whether that insert ran.

export const watchlistEntriesTable = { name: "watchlist_entries" };

const insertedBatches = [];

export const db = {
  insert() {
    return {
      values(rows) {
        return {
          async returning() {
            const batch = rows.map((row, index) => ({ id: insertedBatches.length + index + 1, ...row }));
            insertedBatches.push(batch);
            return batch;
          },
        };
      },
    };
  },
};

export function insertedRowCount() {
  return insertedBatches.reduce((sum, batch) => sum + batch.length, 0);
}

export function resetInserts() {
  insertedBatches.length = 0;
}
