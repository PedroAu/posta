import express from 'express';
import {parseStrictJson} from './intake/strict-json.mjs';

// Mount before the general JSON parser so duplicate fields cannot silently
// change the purpose, time window or revision that the owner selected.
export function revisionJson(limit) {
  return [
    express.raw({type: 'application/json', limit, inflate: false}),
    (req, res, next) => {
      try {
        req.body = parseStrictJson(req.body, {maxBytes: limit, maxDepth: 2});
      } catch {
        return res.status(400).set('Cache-Control', 'no-store').json({error: 'Pedido inválido.'});
      }
      next();
    },
  ];
}
