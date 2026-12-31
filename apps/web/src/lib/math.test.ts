import { expect, test, describe } from 'vitest';
import { validateCoupon } from './promotion-service';
import { FREE_SHIPPING_THRESHOLD, COD_MAX_LIMIT } from './constants';
import { codFeeFor, shippingFeePaise } from './shipping';

const INDORE = { city: 'Indore', state: 'Madhya Pradesh', pincode: '452002' };

describe('Order Math & Pricing Rules', () => {
  const calculateTotal = (subtotalPaise: number, couponCode: string, paymentMethod: 'prepaid' | 'cod') => {
    const promo = validateCoupon(couponCode, subtotalPaise);
    const discount = promo.isValid ? promo.discountPaise : 0;
    const shipping = shippingFeePaise({ subtotalPaise, quantity: 1, to: INDORE });
    const codFee = paymentMethod === 'cod' ? codFeeFor(subtotalPaise - discount + shipping) : 0;
    const total = subtotalPaise - discount + shipping + codFee;
    
    return { subtotalPaise, discount, shipping, codFee, total, promoError: promo.error };
  };

  test('Small order without coupon incurs shipping and no COD fee if prepaid', () => {
    const res = calculateTotal(FREE_SHIPPING_THRESHOLD - 100, '', 'prepaid'); // just under the free-delivery line
    expect(res.discount).toBe(0);
    expect(res.shipping).toBe(3200); // within Indore, one parcel
    expect(res.codFee).toBe(0);
    expect(res.total).toBe(FREE_SHIPPING_THRESHOLD - 100 + 3200);
  });

  test('Order exactly at threshold gets free shipping', () => {
    const res = calculateTotal(FREE_SHIPPING_THRESHOLD, '', 'prepaid');
    expect(res.discount).toBe(0);
    expect(res.shipping).toBe(0);
    expect(res.codFee).toBe(0);
    expect(res.total).toBe(FREE_SHIPPING_THRESHOLD);
  });

  test('Order above threshold gets free shipping', () => {
    const res = calculateTotal(200000, '', 'prepaid'); // ₹2,000
    expect(res.discount).toBe(0);
    expect(res.shipping).toBe(0);
    expect(res.codFee).toBe(0);
    expect(res.total).toBe(200000); // 2000
  });

  test('COD payment incurs COD fee regardless of shipping', () => {
    const below = 89900; // ₹899: below the free-delivery line, small enough for the flat COD fee
    const res1 = calculateTotal(below, '', 'cod'); // Below threshold
    expect(res1.shipping).toBe(3200);
    expect(res1.codFee).toBe(3300); // flat part of the COD fee
    expect(res1.total).toBe(below + 3200 + 3300);

    const res2 = calculateTotal(250000, '', 'cod'); // Above threshold
    expect(res2.shipping).toBe(0);
    expect(res2.codFee).toBe(5000); // 1.8% of 2,500 + 10%, rounded up
    expect(res2.total).toBe(250000 + 5000);
  });

  test('Valid coupon applies discount correctly', () => {
    // 10% off
    const res = calculateTotal(300000, 'RAVEN10', 'prepaid'); // ₹3000
    expect(res.discount).toBe(30000); // 300
    expect(res.shipping).toBe(0);
    expect(res.codFee).toBe(0);
    expect(res.total).toBe(270000); // 2700
  });

  test('Coupon validation fails for invalid code', () => {
    const res = calculateTotal(FREE_SHIPPING_THRESHOLD - 100, 'INVALID', 'prepaid');
    expect(res.discount).toBe(0);
    expect(res.promoError).toBeTruthy();
    expect(res.total).toBe(FREE_SHIPPING_THRESHOLD - 100 + 3200);
  });

  test('COD limits are checked correctly', () => {
    // The maximum COD limit is 3,000. So an order above this should throw or fail.
    // In actual implementation it is checked via route.ts.
    // Let's test the constants.
    expect(COD_MAX_LIMIT).toBe(300000); // Rs 3,000, owner-approved 2026-12-30
  });
});
