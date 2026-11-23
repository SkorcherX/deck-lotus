import express from 'express';
import { authenticate } from '../middleware/auth.js';
import {
  getWishlists, getWishlist, createWishlist, updateWishlist, deleteWishlist,
  addWishlistItem, addWishlistItemsBulk, updateWishlistItem, removeWishlistItem,
  moveToWanted, WishlistError,
} from '../services/wishlistService.js';

const router = express.Router();
router.use(authenticate);

/** Route handler that maps WishlistError to its status and passes the rest on. */
const handle = (fn) => (req, res, next) => {
  try {
    res.json(fn(req));
  } catch (error) {
    if (error instanceof WishlistError) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
};

const id = (value) => parseInt(value, 10);

router.get('/', handle((req) => ({ wishlists: getWishlists(req.user.id) })));
router.post('/', handle((req) => createWishlist(req.user.id, req.body || {})));
router.get('/:id', handle((req) => getWishlist(req.user.id, id(req.params.id))));
router.put('/:id', handle((req) => updateWishlist(req.user.id, id(req.params.id), req.body || {})));
router.delete('/:id', handle((req) => deleteWishlist(req.user.id, id(req.params.id))));

router.post('/:id/items', handle((req) => ({ added: addWishlistItem(req.user.id, id(req.params.id), req.body || {}) })));
router.post('/:id/items/bulk', handle((req) => addWishlistItemsBulk(req.user.id, id(req.params.id), String(req.body?.text || ''))));
router.put('/items/:itemId', handle((req) => updateWishlistItem(req.user.id, id(req.params.itemId), req.body || {})));
router.delete('/items/:itemId', handle((req) => removeWishlistItem(req.user.id, id(req.params.itemId))));

/** POST /:id/move-to-wanted — `{ itemIds?, keep? }`: ready to buy. */
router.post('/:id/move-to-wanted', handle((req) => moveToWanted(req.user.id, id(req.params.id), req.body || {})));

export default router;
