import type { EbayApiClient } from '@/api/client/ebayApiClient.js';
import { MarketingApi } from '@/api/marketing-and-promotions/marketing.js';
import { executeTool } from '@/tools/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const codedCouponRequest = {
  marketplaceId: 'EBAY_US',
  promotionType: 'CODED_COUPON',
  promotionStatus: 'DRAFT',
  name: 'Public coupon',
  description: 'Ten percent off',
  startDate: '2026-12-06T00:00:00Z',
  endDate: '2026-12-20T00:00:00Z',
  promotionImageUrl: 'https://example.com/coupon.png',
  applyDiscountToSingleItemOnly: true,
  budget: { currency: 'USD', value: '500' },
  couponConfiguration: {
    couponCode: 'PUBLIC10OFF',
    couponType: 'PUBLIC_SINGLE_SELLER_COUPON',
    maxCouponRedemptionPerUser: 1,
  },
  discountRules: [
    {
      discountBenefit: { percentageOffItem: '10' },
      discountSpecification: { minQuantity: 1 },
    },
  ],
};

const codedCouponWithCap = {
  ...codedCouponRequest,
  discountRules: [
    {
      discountBenefit: {
        percentageOffItem: '10',
        maxDiscountAmount: { value: '15', currency: 'USD' },
      },
      discountSpecification: { minQuantity: 1 },
      maxDiscountAmount: { value: 25, currency: 'USD' },
    },
  ],
};

describe('coded coupon item promotion request body', () => {
  let mockClient: EbayApiClient;
  let api: { marketing: MarketingApi };

  beforeEach(() => {
    mockClient = {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue({}),
      put: vi.fn().mockResolvedValue({}),
      delete: vi.fn(),
    } as unknown as EbayApiClient;
    api = { marketing: new MarketingApi(mockClient) };
  });

  it('leaves create and update unchanged when maxDiscountAmount is omitted', async () => {
    await executeTool(api as never, 'ebay_create_item_promotion', { request: codedCouponRequest });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/sell/marketing/v1/item_promotion',
      codedCouponRequest,
    );
    expect(JSON.stringify(vi.mocked(mockClient.post).mock.calls[0]?.[1])).not.toContain(
      'maxDiscountAmount',
    );

    await executeTool(api as never, 'ebay_update_item_promotion', {
      promotionId: 'promo-1',
      request: codedCouponRequest,
    });
    expect(mockClient.put).toHaveBeenCalledWith(
      '/sell/marketing/v1/item_promotion/promo-1',
      codedCouponRequest,
    );
  });

  it('keeps a string or number maxDiscountAmount on the rule and on the benefit', async () => {
    await executeTool(api as never, 'ebay_create_item_promotion', { request: codedCouponWithCap });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/sell/marketing/v1/item_promotion',
      codedCouponWithCap,
    );

    const createdBody = vi.mocked(mockClient.post).mock.calls[0]?.[1] as {
      discountRules: Array<{
        maxDiscountAmount: { value: number; currency: string };
        discountBenefit: { maxDiscountAmount: { value: string; currency: string } };
      }>;
    };
    expect(createdBody.discountRules[0]?.maxDiscountAmount.value).toBe(25);
    expect(createdBody.discountRules[0]?.discountBenefit.maxDiscountAmount.value).toBe('15');

    await executeTool(api as never, 'ebay_update_item_promotion', {
      promotionId: 'promo-1',
      request: codedCouponWithCap,
    });
    expect(mockClient.put).toHaveBeenCalledWith(
      '/sell/marketing/v1/item_promotion/promo-1',
      codedCouponWithCap,
    );
  });
});
