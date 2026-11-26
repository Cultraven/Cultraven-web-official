import { describe, it, expect, beforeEach } from 'vitest';
import { useCartStore, cartSku, MAX_PER_LINE, type CartItem } from './cart';

const item: Omit<CartItem, 'quantity'> = {
  productId: 'p1',
  slug: 'test-shirt',
  sku: 'SKU-001',
  title: 'Test Shirt',
  size: 'M',
  color: 'Black',
  pricePaise: 100000,
  image: 'img.jpg',
};

describe('Cart Store', () => {
  beforeEach(() => {
    // Reset store before each test
    useCartStore.setState({ items: [], couponCode: null });
  });

  it('adds an item to the cart', () => {
    useCartStore.getState().addItem(item);

    const items = useCartStore.getState().items;
    expect(items.length).toBe(1);
    expect(items[0].productId).toBe('p1');
    expect(items[0].quantity).toBe(1);
  });

  it('increments quantity if item already exists', () => {
    useCartStore.getState().addItem(item);
    useCartStore.getState().addItem(item);

    const items = useCartStore.getState().items;
    expect(items.length).toBe(1);
    expect(items[0].quantity).toBe(2);
  });

  it('removes an item from the cart', () => {
    useCartStore.getState().addItem(item);
    useCartStore.getState().removeItem('SKU-001');

    const items = useCartStore.getState().items;
    expect(items.length).toBe(0);
  });

  it('clears the cart completely', () => {
    useCartStore.getState().addItem(item);
    useCartStore.getState().clearCart();

    const items = useCartStore.getState().items;
    expect(items.length).toBe(0);
  });
});

describe('Cart lines', () => {
  beforeEach(() => useCartStore.setState({ items: [], couponCode: null }));

  it('keeps one line per product, size and colour even when buttons save different ids', () => {
    useCartStore.getState().addItem(item);
    useCartStore.getState().addItem({ ...item, sku: 'other-id' });
    useCartStore.getState().addItems([{ ...item, sku: 'third-id' }]);
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(useCartStore.getState().items[0].quantity).toBe(3);
    useCartStore.getState().addItem({ ...item, color: 'Red', sku: 'red' });
    expect(useCartStore.getState().items).toHaveLength(2);
  });

  it('never holds more than the limit on one line', () => {
    useCartStore.getState().addItem(item, 8);
    useCartStore.getState().addItem(item, 8);
    expect(useCartStore.getState().items[0].quantity).toBe(MAX_PER_LINE);
    useCartStore.getState().setQuantity('SKU-001', 99);
    expect(useCartStore.getState().items[0].quantity).toBe(MAX_PER_LINE);
    expect(cartSku('tee', 'XL', 'Pearl White')).toBe('tee-XL-PEARL-WHITE');
  });
});
