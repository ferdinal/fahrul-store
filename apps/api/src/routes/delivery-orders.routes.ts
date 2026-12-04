import { Router, type Router as ExpressRouter } from 'express';
import mongoose from 'mongoose';

import { CustomerOrderModel } from '@fahrul-store/database';
import { authenticate, requireRole } from '../middlewares/auth.middleware.js';

const router: ExpressRouter = Router();

router.use(authenticate, requireRole('delivery'));

router.get('/', async (_req, res) => {
  try {
    const orders = await CustomerOrderModel.find({
      status: { $in: ['fulfilled', 'completed'] },
    })
      .populate('items.product', 'name version body')
      .sort({ updatedAt: -1, orderDate: -1 })
      .lean();

    return res.json({ success: true, data: orders });
  } catch (error) {
    console.error('GET /api/delivery-orders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil daftar delivery order.',
    });
  }
});

router.patch('/:id/deliver', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'Customer order ID tidak valid.',
      });
    }

    const order = await CustomerOrderModel.findById(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Customer order tidak ditemukan.',
      });
    }

    if (order.status !== 'fulfilled') {
      return res.status(409).json({
        success: false,
        message: 'Hanya customer order berstatus fulfilled yang dapat dikirim.',
      });
    }

    order.status = 'completed';
    order.set('completedAt', new Date());
    await order.save();
    await order.populate('items.product', 'name version body');

    return res.json({
      success: true,
      message: 'Customer order berhasil diselesaikan dan diubah menjadi completed.',
      data: order,
    });
  } catch (error) {
    console.error('PATCH /api/delivery-orders/:id/deliver error:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengubah status customer order.',
    });
  }
});

export default router;
