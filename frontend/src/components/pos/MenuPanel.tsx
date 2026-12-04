import React, { useState, useEffect } from 'react';
import { usePOS } from '@/lib/POSContext';
import { dealsAPI } from '@/api/index';
import { Tag } from 'lucide-react';
import { DEAL_GROUP_TABS } from '@/lib/constants';
import { useSettings } from '@/lib/SettingsContext';

interface MenuItem {
  id: number;
  name: string;
  category: string;
  price: number;
  image_url?: string;
  has_variants?: number;
  variants?: { id: number; label: string; price: number; sort_order: number }[];
}

interface DealItem {
  menu_item_id: number;
  name: string;
  price: number;
  category: string;
  quantity: number;
  variant_id?: number | null;
  variant_label?: string | null;
  variant_price?: number | null;
}

interface Deal {
  id: number;
  name: string;
  description: string;
  price: number;
  image_url: string | null;
  active: number;
  deal_group?: string;
  items: DealItem[];
}

interface MenuPanelProps {
  onAddToCart: (item: { id: number; name: string; price: number; isDeal?: boolean; variant_id?: number | null }) => void;
  search: string;
}

interface ItemCardProps {
  item: MenuItem;
  onAdd: () => void;
}

interface DealCardProps {
  deal: Deal;
  onAdd: () => void;
}

function getFoodImage(name: string): string {
  let seed = 0;
  for (let i = 0; i < name.length; i++) seed += name.charCodeAt(i);
  const prompt = encodeURIComponent(`${name} food dish appetizing`);
  return `https://image.pollinations.ai/prompt/${prompt}?width=300&height=200&nologo=true&seed=${seed}`;
}

/**
 * Deal lines where the customer picks the flavour at the till.
 *
 * A deal says "a Blaze Special pizza" or "a pasta"; which flavour is decided
 * when the order is rung up, not when the deal is built. These are the
 * categories where that choice applies — every pizza line (the regular pizzas,
 * the speciality Blaze Special line, and the stuffed-crust line) and the pastas.
 *
 * Each slot offers the flavours of its *own* category, so a Blaze Special line
 * offers Blaze Special flavours and a pasta line offers pastas. The deal's
 * price is unchanged by the choice, so the size the deal line fixes (Small,
 * Medium, F1 …) is what the deal is priced for — the flavour is free to vary
 * within that size.
 *
 * Recognised by category name rather than a flag on the line, so a deal built
 * on the dashboard needs nothing special: pointing a line at a pizza or a pasta
 * is enough. "Stuff Crust" is caught by /crust/, "Regular Pizza" by /pizza/,
 * and "Blaze Special" — which names neither — is listed explicitly.
 */
const isFlavourCategory = (category?: string) =>
  !!category && (/pizza|crust/i.test(category) || category === 'Blaze Special' || category === 'Pasta');

/**
 * One entry per item the customer chooses a flavour for.
 *
 * A line for two pizzas becomes two slots, because a customer buying a
 * two-pizza deal will usually want two different flavours — collapsing them
 * into one choice is the commonest way to get this wrong. Each slot carries its
 * own category, so the picker can offer the right flavours, and the size the
 * deal fixed for it.
 */
function flavourSlots(deal: Deal): { key: string; size: string | null; category: string }[] {
  const slots: { key: string; size: string | null; category: string }[] = [];
  (deal.items || []).filter(i => isFlavourCategory(i.category)).forEach((line, li) => {
    for (let n = 0; n < Math.max(1, line.quantity || 1); n++) {
      slots.push({ key: `${li}-${n}`, size: line.variant_label || null, category: line.category });
    }
  });
  return slots;
}

// DEAL_GROUPS previously lived here AND in Deals.tsx. Single source of
// truth is now @/lib/constants so the two can never drift apart again.

export default function MenuPanel({ onAddToCart, search }: MenuPanelProps) {
  const { formatMoney } = useSettings();
  const { menuItems } = usePOS();
  const [activeCategory, setActiveCategory] = useState('All');
  const [activeDealGroup, setActiveDealGroup] = useState('All Deals');
  const [deals, setDeals] = useState<Deal[]>([]);
  const [dealsLoading, setDealsLoading] = useState(true);
  const [selectedVariantItem, setSelectedVariantItem] = useState<MenuItem | null>(null);
  // The deal awaiting a flavour choice, and the flavour picked for each of its
  // pizza slots (slot key -> flavour name).
  const [flavourDeal, setFlavourDeal] = useState<Deal | null>(null);
  const [flavourChoices, setFlavourChoices] = useState<Record<string, string>>({});
  const [selectedTopping, setSelectedTopping] = useState<number>(0);

  useEffect(() => {
    loadDeals();
  }, []);

  const loadDeals = async () => {
    setDealsLoading(true);
    try {
      const dealsData = await dealsAPI.getAll();
      setDeals(dealsData);
    } catch (err) {
      console.error('Failed to load deals:', err);
    } finally {
      setDealsLoading(false);
    }
  };

  const categories = ['All', 'Deals', ...new Set(menuItems.map(item => item.category))];

  const filteredItems = menuItems.filter(item => {
    if (search) return item.name.toLowerCase().includes(search.toLowerCase());
    return activeCategory === 'All' || item.category === activeCategory;
  });

  const showDeals = activeCategory === 'Deals';
  const filteredDeals = deals.filter(deal => {
    if (search) return deal.name.toLowerCase().includes(search.toLowerCase());
    if (activeDealGroup === 'All Deals') return true;
    return deal.deal_group === activeDealGroup;
  });

  const handleCategoryChange = (cat: string) => {
    setActiveCategory(cat);
    if (cat !== 'Deals') setActiveDealGroup('All Deals');
  };

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>

      {/* Category Tabs */}
      <div
        style={{
          height: 46,
          background: '#FFFFFF',
          borderBottom: '1px solid #EBEBEB',
          padding: '0 16px',
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          overflowX: 'auto',
          flexShrink: 0,
          scrollbarWidth: 'none',
        }}
      >
        {categories.map(cat => {
          const isActive = activeCategory === cat;
          return (
            <button
              key={cat}
              onClick={() => handleCategoryChange(cat)}
              style={{
                padding: '5px 14px',
                borderRadius: 7,
                fontSize: 13,
                fontWeight: isActive ? 600 : 500,
                color: isActive ? '#DC2626' : '#A3A39A',
                background: isActive ? '#FEEFD0' : 'transparent',
                border: isActive ? '1.5px solid #F2D9A0' : '1.5px solid transparent',
                cursor: 'pointer',
                flexShrink: 0,
                transition: 'all 140ms',
                whiteSpace: 'nowrap',
              }}
              onMouseEnter={e => {
                if (!isActive) {
                  e.currentTarget.style.color = '#6B6B63';
                  e.currentTarget.style.background = '#F5F5F0';
                }
              }}
              onMouseLeave={e => {
                if (!isActive) {
                  e.currentTarget.style.color = '#A3A39A';
                  e.currentTarget.style.background = 'transparent';
                }
              }}
            >
              {cat}
            </button>
          );
        })}
      </div>

      {/* Deal Sub-Categories — only visible inside Deals tab */}
      {activeCategory === 'Deals' && (
        <div
          style={{
            height: 38,
            background: '#FAFAF8',
            borderBottom: '1px solid #EBEBEB',
            padding: '0 16px',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            overflowX: 'auto',
            flexShrink: 0,
            scrollbarWidth: 'none',
          }}
        >
          {DEAL_GROUP_TABS.map(group => {
            const isActive = activeDealGroup === group;
            return (
              <button
                key={group}
                onClick={() => setActiveDealGroup(group)}
                style={{
                  padding: '3px 10px',
                  borderRadius: 6,
                  fontSize: 11,
                  fontWeight: isActive ? 600 : 500,
                  color: isActive ? '#DC2626' : '#A3A39A',
                  background: isActive ? '#FEEFD0' : 'transparent',
                  border: isActive ? '1px solid #F2D9A0' : '1px solid transparent',
                  cursor: 'pointer',
                  flexShrink: 0,
                  transition: 'all 140ms',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={e => {
                  if (!isActive) {
                    e.currentTarget.style.color = '#6B6B63';
                    e.currentTarget.style.background = '#F5F5F0';
                  }
                }}
                onMouseLeave={e => {
                  if (!isActive) {
                    e.currentTarget.style.color = '#A3A39A';
                    e.currentTarget.style.background = 'transparent';
                  }
                }}
              >
                {group}
              </button>
            );
          })}
        </div>
      )}

      {/* Item Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gridAutoRows: '190px',
          gap: 14,
          padding: 16,
          overflowY: 'auto',
          flex: 1,
          alignContent: 'start',
          background: '#F5F5F0',
        }}
      >
        {showDeals && filteredDeals.map(deal => (
          <DealCard key={deal.id} deal={deal} onAdd={() => {
            // A deal containing a pizza or pasta cannot go to the kitchen
            // without a flavour, so ask before it reaches the cart rather than
            // leaving the cashier to remember.
            if (flavourSlots(deal).length > 0) {
              setFlavourDeal(deal);
              setFlavourChoices({});
            } else {
              onAddToCart({ id: deal.id, name: deal.name, price: deal.price, isDeal: true });
            }
          }} />
        ))}
        {activeCategory !== 'Deals' && filteredItems.map(item => (
          <ItemCard key={item.id} item={item} onAdd={() => {
            if (item.has_variants === 1 && item.variants && item.variants.length > 0) {
              setSelectedVariantItem(item);
              setSelectedTopping(0);
            } else {
              onAddToCart(item);
            }
          }} />
        ))}
      </div>

      {/*
        Pizza flavour for a deal.

        The deal's own price is unchanged — this only records which flavour the
        kitchen should make. The chosen flavours are appended to the cart line's
        name, which is what is stored on the order and printed on the kitchen
        ticket, so the flavour survives a reprint.
      */}
      {flavourDeal && (() => {
        const slots = flavourSlots(flavourDeal);
        const allChosen = slots.every(sl => flavourChoices[sl.key]);

        const confirm = () => {
          const chosen = slots.map(sl => flavourChoices[sl.key]).filter(Boolean);
          onAddToCart({
            id: flavourDeal.id,
            name: chosen.length ? `${flavourDeal.name} (${chosen.join(', ')})` : flavourDeal.name,
            price: flavourDeal.price,
            isDeal: true,
          });
          setFlavourDeal(null);
          setFlavourChoices({});
        };

        return (
          <div
            style={{
              position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
              backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 50,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
            onClick={() => setFlavourDeal(null)}
          >
            <div
              style={{
                background: '#FFFFFF', borderRadius: 16, width: '90%', maxWidth: 460,
                maxHeight: '85vh', overflowY: 'auto', padding: 24,
                display: 'flex', flexDirection: 'column', gap: 16,
              }}
              onClick={e => e.stopPropagation()}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: 19, fontWeight: 700, color: '#111110' }}>
                    {flavourDeal.name}
                  </h3>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: '#6B6B63' }}>
                    {slots.length === 1
                      ? 'Choose the flavour'
                      : `Choose a flavour for each of the ${slots.length} items`}
                  </p>
                </div>
                <button
                  onClick={() => setFlavourDeal(null)}
                  style={{ background: 'none', border: 'none', fontSize: 22, color: '#9A9A92', cursor: 'pointer', lineHeight: 1 }}
                >
                  &times;
                </button>
              </div>

              {slots.map((slot, idx) => {
                // Each slot offers the flavours of its own category — Blaze
                // Special for a Blaze Special line, pastas for a pasta line.
                const slotFlavours = menuItems.filter(
                  (m: MenuItem) => m.category === slot.category
                );
                return (
                <div key={slot.key}>
                  <p style={{ fontSize: 13, fontWeight: 600, color: '#374151', margin: '0 0 8px' }}>
                    {slot.category}{slots.length > 1 ? ` ${idx + 1}` : ''}{slot.size ? ` — ${slot.size}` : ''}
                  </p>
                  {slotFlavours.length === 0 ? (
                    <p style={{ fontSize: 13, color: '#DC2626', margin: 0 }}>
                      No {slot.category} flavours are on the menu, so none can be chosen.
                    </p>
                  ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
                    {slotFlavours.map((f: MenuItem) => {
                      const picked = flavourChoices[slot.key] === f.name;
                      return (
                        <button
                          key={f.id}
                          onClick={() => setFlavourChoices(prev => ({ ...prev, [slot.key]: f.name }))}
                          style={{
                            padding: '11px 12px', borderRadius: 10, textAlign: 'left',
                            fontSize: 14, fontWeight: 600,
                            border: `1.5px solid ${picked ? '#DC2626' : '#EBEBEB'}`,
                            background: picked ? '#FEEFD0' : '#FFFFFF',
                            color: picked ? '#DC2626' : '#111110',
                            cursor: 'pointer', transition: 'all 0.15s',
                          }}
                        >
                          {f.name}
                        </button>
                      );
                    })}
                  </div>
                  )}
                </div>
                );
              })}

              <button
                onClick={confirm}
                disabled={!allChosen}
                style={{
                  height: 46, borderRadius: 10, border: 'none', marginTop: 4,
                  background: allChosen ? '#111111' : '#EBEBEB',
                  color: allChosen ? '#FFFFFF' : '#9A9A92',
                  fontSize: 15, fontWeight: 700,
                  cursor: allChosen ? 'pointer' : 'not-allowed',
                }}
              >
                {allChosen ? 'Add to Order' : 'Choose a flavour to continue'}
              </button>
            </div>
          </div>
        );
      })()}

      {/* Variant Selection Modal */}
      {selectedVariantItem && (
        <div style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.5)',
          zIndex: 50,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center'
        }} onClick={() => setSelectedVariantItem(null)}>
          <div style={{
            background: '#FFFFFF',
            borderRadius: 16,
            width: '90%',
            maxWidth: 400,
            padding: 24,
            boxShadow: '0 10px 25px rgba(0,0,0,0.1)',
            display: 'flex',
            flexDirection: 'column',
            gap: 16
          }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ fontSize: 18, fontWeight: 700, color: '#111110', margin: 0 }}>
                {selectedVariantItem.name}
              </h2>
              <button 
                onClick={() => setSelectedVariantItem(null)}
                style={{ background: 'none', border: 'none', fontSize: 24, cursor: 'pointer', color: '#A3A39A', padding: '0 4px' }}
              >
                &times;
              </button>
            </div>
            
            {selectedVariantItem.category.includes('Pizza') && selectedVariantItem.category !== 'New Addition' && selectedVariantItem.category !== 'Deep Dish' && (
              <div style={{ marginBottom: 4 }}>
                <p style={{ fontSize: 14, color: '#6B6B63', margin: '0 0 8px 0', fontWeight: 600 }}>Add Topping:</p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {[
                    { label: 'None', price: 0 },
                    { label: '+100', price: 100 },
                    { label: '+150', price: 150 },
                    { label: '+200', price: 200 }
                  ].map(top => (
                    <button
                      key={top.label}
                      onClick={() => setSelectedTopping(top.price)}
                      style={{
                        padding: '6px 12px',
                        borderRadius: 999,
                        fontSize: 13,
                        fontWeight: 600,
                        border: `1.5px solid ${selectedTopping === top.price ? '#DC2626' : '#EBEBEB'}`,
                        background: selectedTopping === top.price ? '#FEEFD0' : '#FFFFFF',
                        color: selectedTopping === top.price ? '#DC2626' : '#6B6B63',
                        cursor: 'pointer',
                        transition: 'all 0.2s',
                      }}
                    >
                      {top.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            
            <p style={{ fontSize: 14, color: '#6B6B63', margin: 0, fontWeight: 600 }}>
              {selectedVariantItem.category === 'Ice Cream' ? 'Select a scoop:' : 'Select a size:'}
            </p>
            
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {selectedVariantItem.variants?.map(variant => (
                <button
                  key={variant.id}
                  onClick={() => {
                    const toppingText = selectedTopping > 0 ? ` + Topping ${formatMoney(selectedTopping)}` : '';
                    onAddToCart({
                      id: selectedVariantItem.id,
                      name: `${selectedVariantItem.name} (${variant.label})${toppingText}`,
                      price: variant.price + selectedTopping,
                      variant_id: variant.id
                    });
                    setSelectedVariantItem(null);
                    setSelectedTopping(0);
                  }}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '12px 16px',
                    borderRadius: 12,
                    border: '1.5px solid #EBEBEB',
                    background: '#FFFFFF',
                    cursor: 'pointer',
                    transition: 'all 0.2s ease',
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.borderColor = '#DC2626';
                    e.currentTarget.style.backgroundColor = '#FEEFD0';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.borderColor = '#EBEBEB';
                    e.currentTarget.style.backgroundColor = '#FFFFFF';
                  }}
                >
                  <span style={{ fontSize: 15, fontWeight: 500, color: '#111110' }}>{variant.label}</span>
                  <span style={{ fontSize: 15, fontWeight: 700, color: '#DC2626' }}>{formatMoney(variant.price)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ItemCard({ item, onAdd }: ItemCardProps) {
  const { formatMoney } = useSettings();
  const [pressed, setPressed] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  const handleClick = () => {
    setPressed(true);
    onAdd();
    setTimeout(() => setPressed(false), 150);
  };

  return (
    <div
      onClick={handleClick}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      style={{
        transform: pressed ? 'scale(0.97)' : 'scale(1)',
        background: '#FFFFFF',
        border: '1.5px solid #EBEBEB',
        borderRadius: 12,
        boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
        overflow: 'hidden',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        cursor: 'pointer',
        transition: 'transform 120ms, box-shadow 120ms, border-color 120ms',
      }}
      onMouseEnter={e => {
        e.currentTarget.style.boxShadow = '0 4px 14px rgba(0,0,0,0.09)';
        e.currentTarget.style.borderColor = 'rgba(220,38,38,0.30)';
        if (!pressed) e.currentTarget.style.transform = 'translateY(-2px)';
      }}
      onMouseLeave={e => {
        e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.05)';
        e.currentTarget.style.borderColor = '#EBEBEB';
        e.currentTarget.style.transform = 'scale(1)';
      }}
    >
      {/* Image */}
      <div
        style={{
          height: 118, width: '100%',
          background: '#F5F5F0',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          position: 'relative',
        }}
      >
        {!imgLoaded && !imgError && (
          <div style={{
            width: 88, height: 88, borderRadius: 9999,
            background: '#EBEBEB',
            position: 'absolute',
          }} />
        )}
        {imgError ? (
          <div style={{
            width: 88, height: 88, borderRadius: 9999,
            background: '#F0F0EB',
            border: '3px solid #FFFFFF',
            boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 26,
          }}>
            🍽
          </div>
        ) : (
          <img
            src={item.image_url || getFoodImage(item.name)}
            alt={item.name}
            loading="lazy"
            onLoad={() => setImgLoaded(true)}
            onError={() => setImgError(true)}
            style={{
              width: 88, height: 88, borderRadius: 9999,
              objectFit: 'cover',
              border: '3px solid #FFFFFF',
              boxShadow: '0 2px 8px rgba(0,0,0,0.10)',
              opacity: imgLoaded ? 1 : 0,
              transition: 'opacity 0.3s ease',
              position: 'relative',
            }}
          />
        )}
      </div>

      {/* Text */}
      <div style={{ padding: '10px 12px 12px', flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <div style={{
          fontSize: 13, fontWeight: 500, color: '#111110',
          textAlign: 'center', marginBottom: 5,
          overflow: 'hidden',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          lineHeight: '1.3',
        }}>
          {item.name}
        </div>
        {item.has_variants === 1 ? (
          <div style={{
            fontSize: 11, fontWeight: 700, color: '#FFFFFF', textAlign: 'center',
            background: '#DC2626', padding: '2px 8px', borderRadius: 9999, alignSelf: 'center',
            marginTop: 2
          }}>
            {item.category === 'Ice Cream' ? 'Select Scoop' : 'Select Size'}
          </div>
        ) : (
          <div style={{ fontSize: 13, fontWeight: 700, color: '#DC2626', textAlign: 'center' }}>
            {formatMoney(item.price)}
          </div>
        )}
      </div>
    </div>
  );
}

function DealCard({ deal, onAdd }: DealCardProps) {
  const { formatMoney } = useSettings();
  const [pressed, setPressed] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  const handleClick = () => {
    setPressed(true);
    onAdd();
    setTimeout(() => setPressed(false), 150);
  };

  const originalTotal = deal.items.reduce(
    (s, i) => s + (i.variant_id != null && i.variant_price != null ? i.variant_price : i.price) * i.quantity,
    0
  );
  const savingsPct = originalTotal > 0 ? Math.round(((originalTotal - deal.price) / originalTotal) * 100) : 0;

  return (
    <div
      onClick={handleClick}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      style={{
        transform: pressed ? 'scale(0.97)' : 'scale(1)',
        background: '#FFFFFF',
        border: '1.5px solid #EBEBEB',
        borderRadius: 12,
        boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
        overflow: 'hidden',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        cursor: 'pointer',
        transition: 'transform 120ms, box-shadow 120ms, border-color 120ms',
        position: 'relative',
      }}
      onMouseEnter={e => {
        e.currentTarget.style.boxShadow = '0 4px 14px rgba(0,0,0,0.09)';
        e.currentTarget.style.borderColor = 'rgba(220,38,38,0.30)';
        if (!pressed) e.currentTarget.style.transform = 'translateY(-2px)';
      }}
      onMouseLeave={e => {
        e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.05)';
        e.currentTarget.style.borderColor = '#EBEBEB';
        e.currentTarget.style.transform = 'scale(1)';
      }}
    >
      {/* Deal Badge */}
      {savingsPct > 0 && (
        <div style={{
          position: 'absolute',
          top: 8,
          left: 8,
          background: '#DC2626',
          color: '#FFFFFF',
          padding: '2px 8px',
          borderRadius: 9999,
          fontSize: 10,
          fontWeight: 700,
          zIndex: 10,
          display: 'flex',
          alignItems: 'center',
          gap: 2,
        }}>
          <Tag size={10} />
          DEAL
        </div>
      )}

      {/* Image */}
      <div
        style={{
          height: 118, width: '100%',
          background: '#FEEFD0',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          position: 'relative',
        }}
      >
        {!imgLoaded && !imgError && (
          <div style={{
            width: 88, height: 88, borderRadius: 9999,
            background: '#F2D9A0',
            position: 'absolute',
          }} />
        )}
        {imgError ? (
          <div style={{
            width: 88, height: 88, borderRadius: 9999,
            background: '#FEEFD0',
            border: '3px solid #FFFFFF',
            boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <Tag size={32} color="#DC2626" />
          </div>
        ) : (
          <img
            src={deal.image_url || getFoodImage(deal.name)}
            alt={deal.name}
            loading="lazy"
            onLoad={() => setImgLoaded(true)}
            onError={() => setImgError(true)}
            style={{
              width: 88, height: 88, borderRadius: 9999,
              objectFit: 'cover',
              border: '3px solid #FFFFFF',
              boxShadow: '0 2px 8px rgba(0,0,0,0.10)',
              opacity: imgLoaded ? 1 : 0,
              transition: 'opacity 0.3s ease',
              position: 'relative',
            }}
          />
        )}
      </div>

      {/* Text */}
      <div style={{ padding: '10px 12px 12px', flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <div style={{
          fontSize: 13, fontWeight: 500, color: '#111110',
          textAlign: 'center', marginBottom: 5,
          overflow: 'hidden',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          lineHeight: '1.3',
        }}>
          {deal.name}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: '#DC2626' }}>
            {formatMoney(deal.price)}
          </div>
          {savingsPct > 0 && (
            <div style={{ fontSize: 11, fontWeight: 600, color: '#16A34A' }}>
              {savingsPct}% OFF
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
