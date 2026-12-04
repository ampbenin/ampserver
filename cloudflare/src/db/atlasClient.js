/**
 * Minimal MongoDB Atlas Data API client, built for Cloudflare Workers (fetch only, no deps).
 *
 * NOTE on endpoint: MongoDB's Data API endpoint shape has changed over the years:
 *  - legacy hosted URL: https://data.mongodb-api.com/app/{appId}/endpoint/data/v1/action/{action}
 *  - newer region-specific URL: https://{region}.data.mongodb-api.com/app/{appId}/endpoint/data/v1/action/{action}
 * We default to the legacy global hostname (works for most existing Atlas Data API deployments),
 * but allow overriding the full base URL via `baseUrl` if your Atlas project issued a
 * region-specific endpoint (visible on the Data API admin page in Atlas, under App Services).
 */

const DEFAULT_BASE_HOST = 'https://data.mongodb-api.com';

export function createAtlasClient({ apiKey, appId, dataSource, database, baseUrl }) {
  if (!apiKey || !appId || !dataSource || !database) {
    throw new Error('createAtlasClient requires apiKey, appId, dataSource and database');
  }

  const base = (baseUrl || DEFAULT_BASE_HOST).replace(/\/$/, '');
  const endpointBase = `${base}/app/${appId}/endpoint/data/v1/action`;

  async function callAction(action, extraBody) {
    const res = await fetch(`${endpointBase}/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Request-Headers': '*',
        apiKey,
      },
      body: JSON.stringify({
        dataSource,
        database,
        ...extraBody,
      }),
    });

    let payload;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    if (!res.ok) {
      const message =
        (payload && (payload.error || payload.error_message || payload.message)) ||
        `Atlas Data API request failed with status ${res.status}`;
      throw new Error(message);
    }

    return payload;
  }

  return {
    async findOne(collection, filter = {}, options = {}) {
      const { projection, sort } = options;
      const body = await callAction('findOne', { collection, filter, projection, sort });
      return body?.document ?? null;
    },

    async find(collection, filter = {}, options = {}) {
      const { projection, sort, limit, skip } = options;
      const body = await callAction('find', {
        collection,
        filter,
        projection,
        sort,
        limit,
        skip,
      });
      return body?.documents ?? [];
    },

    async insertOne(collection, document) {
      const body = await callAction('insertOne', { collection, document });
      return body; // { insertedId }
    },

    async insertMany(collection, documents) {
      const body = await callAction('insertMany', { collection, documents });
      return body; // { insertedIds }
    },

    async updateOne(collection, filter, update, options = {}) {
      const { upsert = false } = options;
      const body = await callAction('updateOne', { collection, filter, update, upsert });
      return body; // { matchedCount, modifiedCount, upsertedId }
    },

    async deleteOne(collection, filter) {
      const body = await callAction('deleteOne', { collection, filter });
      return body; // { deletedCount }
    },

    async aggregate(collection, pipeline = []) {
      const body = await callAction('aggregate', { collection, pipeline });
      return body?.documents ?? [];
    },
  };
}
