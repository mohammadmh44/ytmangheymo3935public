import React, { useMemo, useState } from 'react';
import { hexToRgba, normSearchText, previewCats, videoCats } from '../core/utils';
import { useLibrary } from '../state/useLibraryStore';

export const CategoriesTab: React.FC = () => {
  const {
    appData,
    categoryCounts,
    colOf,
    iconOf,
    chColOf,
    chIconOf,
    addCategory,
    updateCategoryMeta,
    deleteCategories,
    reorderCategories,
    setArchiveCat,
    setActiveChannelCat,
    setActiveTab,
    openModal,
    toast,
  } = useLibrary();

  const [scope, setScope] = useState<'video' | 'channel'>('video');
  const [catSearch, setCatSearch] = useState('');
  const [quickNewName, setQuickNewName] = useState('');
  const [selectedCats, setSelectedCats] = useState<Set<string>>(() => new Set());
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});

  const channelCatCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const ch of appData.channels) {
      for (const c of videoCats(ch)) {
        map.set(c, (map.get(c) || 0) + 1);
      }
    }
    return map;
  }, [appData.channels]);

  const previewCatCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const pv of appData.previewQueue) {
      for (const c of previewCats(pv)) {
        map.set(c, (map.get(c) || 0) + 1);
      }
    }
    return map;
  }, [appData.previewQueue]);

  const categoriesList =
    scope === 'video' ? appData.categories : appData.channelCategories;

  const filteredCats = useMemo(() => {
    const q = normSearchText(catSearch);
    if (!q) return categoriesList;
    return categoriesList.filter(c => normSearchText(c).includes(q));
  }, [categoriesList, catSearch]);

  const selectableVisibleCats = useMemo(
    () => filteredCats.filter(c => c !== 'عمومی'),
    [filteredCats]
  );

  const allCatsSelected =
    selectableVisibleCats.length > 0 &&
    selectableVisibleCats.every(c => selectedCats.has(c));

  const toggleCatCheck = (name: string) => {
    if (name === 'عمومی') return;
    setSelectedCats(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleSelectAllCats = () => {
    if (allCatsSelected) {
      setSelectedCats(prev => {
        const next = new Set(prev);
        selectableVisibleCats.forEach(c => next.delete(c));
        return next;
      });
    } else {
      setSelectedCats(prev => {
        const next = new Set(prev);
        selectableVisibleCats.forEach(c => next.add(c));
        return next;
      });
    }
  };

  const handleBulkDeleteCats = () => {
    const list = [...selectedCats].filter(c => c !== 'عمومی');
    if (!list.length) {
      toast('حداقل یک دسته‌بندی (غیر از عمومی) را انتخاب کنید');
      return;
    }
    deleteCategories(scope, list);
    setSelectedCats(new Set());
  };

  const handleQuickCreateCat = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = quickNewName.trim();
    if (!clean) return;
    if (addCategory(scope, clean)) {
      setQuickNewName('');
    }
  };

  const handleOpenCatInTab = (cat: string) => {
    if (scope === 'video') {
      setArchiveCat(cat);
      setActiveTab('archive');
    } else {
      setActiveChannelCat(cat);
      setActiveTab('channels');
    }
  };

  return (
    <section className="tab-panel" aria-label="مدیریت دسته‌بندی‌ها و رنگ‌ها">
      <div id="category-manager-section" className="section">
        <div className="cats-head-top">
          <div>
            <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>
              🗂️ مدیریت کامل دسته‌بندی‌ها و رنگ‌ها
            </h2>
            <p style={{ margin: 0, fontSize: 13.5, opacity: 0.78 }}>
              گروه بسازید، ترتیب را عوض کنید، اسم، رنگ و ایموجی دسته‌ها را ویرایش کنید یا دسته‌های اضافی را یکجا حذف کنید.
            </p>
          </div>
          <div className="cats-scope-switch" role="group" aria-label="نوع دسته‌بندی">
            <button
              type="button"
              className={`chip ${scope === 'video' ? 'active' : ''}`}
              onClick={() => {
                setScope('video');
                setSelectedCats(new Set());
                setNameDrafts({});
              }}
            >
              📁 دسته‌های ویدیوها ({appData.categories.length})
            </button>
            <button
              type="button"
              className={`chip ${scope === 'channel' ? 'active' : ''}`}
              onClick={() => {
                setScope('channel');
                setSelectedCats(new Set());
                setNameDrafts({});
              }}
            >
              📡 دسته‌های کانال‌ها ({appData.channelCategories.length})
            </button>
          </div>
        </div>

        <form onSubmit={handleQuickCreateCat} className="cats-toolbar">
          <input
            type="search"
            placeholder="🔍 جستجو در دسته‌بندی‌ها..."
            aria-label="جستجو در دسته‌بندی‌ها"
            value={catSearch}
            onChange={e => setCatSearch(e.target.value)}
            style={{ flex: '1 1 200px', minWidth: 160 }}
          />
          <input
            type="text"
            placeholder={
              scope === 'video' ? 'نام سریع گروه جدید...' : 'نام سریع دسته کانال جدید...'
            }
            aria-label="نام سریع دسته جدید"
            value={quickNewName}
            onChange={e => setQuickNewName(e.target.value)}
            style={{ flex: '1 1 180px', minWidth: 150 }}
          />
          <button type="submit" className="success">
            ➕ ساخت سریع
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => openModal({ type: 'new-group', kind: scope })}
          >
            🎨 ساخت با رنگ و ایموجی
          </button>
          {selectableVisibleCats.length > 0 && (
            <button type="button" className="outline" onClick={toggleSelectAllCats}>
              {allCatsSelected ? '✖️ لغو تیک همه' : '☑️ انتخاب همه'}
            </button>
          )}
          {selectedCats.size > 0 && (
            <button type="button" className="danger" onClick={handleBulkDeleteCats}>
              🗑️ حذف انتخاب‌شده‌ها ({selectedCats.size})
            </button>
          )}
        </form>

        {filteredCats.length === 0 ? (
          <div style={{ color: '#888', padding: '10px 0' }}>
            دسته‌بندی با این عبارت پیدا نشد.
          </div>
        ) : (
          <div className="cats-manage-grid">
            {filteredCats.map(cat => {
              const locked = cat === 'عمومی';
              const color = scope === 'video' ? colOf(cat) : chColOf(cat);
              const icon = scope === 'video' ? iconOf(cat) : chIconOf(cat);
              const count =
                scope === 'video'
                  ? categoryCounts.get(cat) || 0
                  : channelCatCounts.get(cat) || 0;
              const pvCount = scope === 'video' ? previewCatCounts.get(cat) || 0 : 0;
              const draftName = nameDrafts[cat] ?? cat;
              const nameDirty = !locked && draftName.trim() !== '' && draftName.trim() !== cat;
              const isChecked = selectedCats.has(cat);
              const realIdx = categoriesList.indexOf(cat);
              const totalCats = categoriesList.length;

              return (
                <div
                  key={cat}
                  draggable={!normSearchText(catSearch)}
                  onDragStart={e => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/cat-manage-idx', String(realIdx));
                  }}
                  onDragOver={e => {
                    if (!normSearchText(catSearch)) e.preventDefault();
                  }}
                  onDrop={e => {
                    e.preventDefault();
                    const raw = e.dataTransfer.getData('text/cat-manage-idx');
                    if (!raw) return;
                    const fromIdx = Number(raw);
                    if (Number.isFinite(fromIdx) && realIdx >= 0) {
                      reorderCategories(scope, fromIdx, realIdx);
                    }
                  }}
                  className={`cat-manage-card ${isChecked ? 'selected' : ''}`}
                  style={{
                    borderInlineStart: `5px solid ${color}`,
                  }}
                >
                  <div className="cat-manage-top">
                    <label className="cat-manage-check">
                      <input
                        type="checkbox"
                        disabled={locked}
                        checked={isChecked}
                        onChange={() => toggleCatCheck(cat)}
                        aria-label={`انتخاب دسته ${cat}`}
                      />
                    </label>
                    <span
                      className="cat-manage-badge-icon"
                      style={{ background: hexToRgba(color, 0.2) }}
                    >
                      {icon}
                    </span>
                    <input
                      type="text"
                      className="cat-manage-name-input"
                      value={draftName}
                      disabled={locked}
                      aria-label={`نام دسته ${cat}`}
                      onChange={e =>
                        setNameDrafts(prev => ({ ...prev, [cat]: e.target.value }))
                      }
                      onKeyDown={e => {
                        if (e.key === 'Enter' && nameDirty) {
                          e.preventDefault();
                          const ok = updateCategoryMeta(scope, cat, draftName, color, icon);
                          if (ok) {
                            setNameDrafts(prev => {
                              const copy = { ...prev };
                              delete copy[cat];
                              return copy;
                            });
                          }
                        }
                      }}
                    />
                    <input
                      type="text"
                      className="cat-manage-emoji-input"
                      value={icon}
                      maxLength={6}
                      aria-label={`ایموجی دسته ${cat}`}
                      title="تغییر ایموجی"
                      onChange={e =>
                        updateCategoryMeta(
                          scope,
                          cat,
                          cat,
                          color,
                          e.target.value || (scope === 'video' ? '📁' : '📡')
                        )
                      }
                    />
                    <input
                      type="color"
                      className="cat-manage-color-input"
                      value={/^#[0-9a-f]{6}$/i.test(color) ? color : '#555555'}
                      aria-label={`رنگ دسته ${cat}`}
                      title="تغییر رنگ"
                      onChange={e => updateCategoryMeta(scope, cat, cat, e.target.value, icon)}
                    />
                  </div>

                  <div className="cat-manage-bottom">
                    <div className="cat-manage-stats">
                      <span className="cat-stat-pill">
                        {scope === 'video' ? `🎬 ${count} در آرشیو` : `📡 ${count} کانال`}
                      </span>
                      {pvCount > 0 && (
                        <span className="cat-stat-pill">📝 {pvCount} پیش‌نمایش</span>
                      )}
                      {locked && <span className="cat-stat-pill">🔒 پیش‌فرض</span>}
                    </div>

                    <div className="cat-manage-actions">
                      {nameDirty && (
                        <button
                          type="button"
                          className="success"
                          style={{ padding: '5px 11px', fontSize: 13.5 }}
                          onClick={() => {
                            const ok = updateCategoryMeta(scope, cat, draftName, color, icon);
                            if (ok) {
                              setNameDrafts(prev => {
                                const copy = { ...prev };
                                delete copy[cat];
                                return copy;
                              });
                            }
                          }}
                        >
                          💾 ذخیره نام
                        </button>
                      )}
                      <button
                        type="button"
                        className="cat-ord-btn"
                        title="انتقال به بالا"
                        aria-label={`انتقال ${cat} به بالا`}
                        disabled={realIdx <= 0}
                        onClick={() => reorderCategories(scope, realIdx, realIdx - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="cat-ord-btn"
                        title="انتقال به پایین"
                        aria-label={`انتقال ${cat} به پایین`}
                        disabled={realIdx < 0 || realIdx >= totalCats - 1}
                        onClick={() => reorderCategories(scope, realIdx, realIdx + 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="outline"
                        style={{ padding: '5px 10px', fontSize: 13 }}
                        onClick={() => handleOpenCatInTab(cat)}
                        title={
                          scope === 'video'
                            ? 'نمایش ویدیوهای این دسته در آرشیو'
                            : 'نمایش کانال‌های این دسته'
                        }
                      >
                        🔍 نمایش
                      </button>
                      <button
                        type="button"
                        className="outline"
                        style={{ padding: '5px 10px', fontSize: 13 }}
                        onClick={() => openModal({ type: 'group-editor', kind: scope, name: cat })}
                        title="ویرایش پیشرفته (رنگ و ایموجی)"
                      >
                        🎨 ویرایش
                      </button>
                      {!locked && (
                        <button
                          type="button"
                          className="danger"
                          style={{ padding: '5px 10px', fontSize: 13 }}
                          onClick={() => deleteCategories(scope, [cat])}
                          title="حذف این دسته (مواردش به عمومی می‌روند)"
                        >
                          🗑️
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
