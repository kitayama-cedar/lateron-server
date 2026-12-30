import type { SiteSettings } from './model';

export const pricingDefaults = {
  pro: { price: '¥68', originalPrice: '原价 ¥88/年', earlyBirdActive: true },
  proPlus: {
    price: '¥108',
    originalPrice: '原价 ¥148/年',
    earlyBirdActive: true,
  },
  packs: {
    small: { price: '¥6', points: '6,000 点', unitPrice: '¥0.001 / 点' },
    medium: { price: '¥18', points: '20,000 点', unitPrice: '¥0.0009 / 点' },
    large: { price: '¥48', points: '60,000 点', unitPrice: '¥0.0008 / 点' },
  },
};

export function effectivePricing(pricing: SiteSettings['pricing']) {
  return {
    ...pricing,
    pro: { ...pricingDefaults.pro, ...pricing.pro },
    proPlus: { ...pricingDefaults.proPlus, ...pricing.proPlus },
    packs: {
      small: { ...pricingDefaults.packs.small, ...pricing.packs?.small },
      medium: { ...pricingDefaults.packs.medium, ...pricing.packs?.medium },
      large: { ...pricingDefaults.packs.large, ...pricing.packs?.large },
    },
  };
}
