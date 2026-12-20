import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { cn } from "../../lib/cn";
import "./SearchableSelect.css";

export type SearchableSelectOption = {
  value: string;
  label: string;
  description?: string;
  meta?: string;
  keywords?: readonly string[];
  disabled?: boolean;
};

export type SearchableSelectProps = {
  id?: string;
  name?: string;
  value: string;
  options: readonly SearchableSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  clearLabel?: string;
  clearable?: boolean;
  clearValue?: string;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
  dropdownClassName?: string;
  minDropdownWidth?: number;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
};

type IndexedOption = {
  option: SearchableSelectOption;
  labelNorm: string;
  valueNorm: string;
  descNorm: string;
  keywordsNorm: string[];
  fields: string[];
};

const INITIAL_VISIBLE_COUNT = 120;
const VISIBLE_COUNT_STEP = 120;
const PAGE_JUMP_STEP = 8;
const VIEWPORT_MARGIN = 8;
const PANEL_GAP = 6;
const MIN_OPEN_BELOW_SPACE = 220;
const MAX_PANEL_HEIGHT = 340;

function supportsNativePopover(): boolean {
  return typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, tokens: readonly string[]): ReactNode {
  if (!text || tokens.length === 0) {
    return text;
  }

  const uniqueTokens = Array.from(new Set(tokens.filter((token) => token.length > 0)))
    .sort((a, b) => b.length - a.length);
  if (uniqueTokens.length === 0) {
    return text;
  }

  const pattern = new RegExp(`(${uniqueTokens.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(pattern);
  if (parts.length <= 1) {
    return text;
  }

  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="searchable-select-mark">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function scoreOptionMatch(item: IndexedOption, normalizedQuery: string, tokens: readonly string[]): number {
  for (const token of tokens) {
    if (!item.fields.some((field) => field.includes(token))) {
      return -1;
    }
  }

  if (
    item.valueNorm === normalizedQuery ||
    item.labelNorm === normalizedQuery ||
    item.keywordsNorm.some((keyword) => keyword === normalizedQuery)
  ) {
    return 0;
  }

  if (
    item.valueNorm.startsWith(normalizedQuery) ||
    item.labelNorm.startsWith(normalizedQuery) ||
    item.keywordsNorm.some((keyword) => keyword.startsWith(normalizedQuery))
  ) {
    return 1;
  }

  if (item.labelNorm.includes(normalizedQuery)) {
    return 2;
  }

  if (tokens.every((token) => item.labelNorm.includes(token))) {
    return 3;
  }

  return 4;
}

function findNextEnabledIndex(
  options: readonly SearchableSelectOption[],
  startIndex: number,
  direction: 1 | -1
): number {
  const count = options.length;
  if (count === 0) {
    return -1;
  }

  for (let step = 0; step < count; step += 1) {
    const idx = (startIndex + direction * step + count) % count;
    if (!options[idx]?.disabled) {
      return idx;
    }
  }
  return -1;
}

function scrollOptionIntoListbox(listEl: HTMLElement | null, optionEl: HTMLElement | null, center = false): void {
  if (!listEl || !optionEl) {
    return;
  }

  const listRect = listEl.getBoundingClientRect();
  const itemRect = optionEl.getBoundingClientRect();
  const itemTopInList = itemRect.top - listRect.top + listEl.scrollTop;
  const itemBottomInList = itemTopInList + itemRect.height;

  if (center) {
    const targetTop = itemTopInList - listEl.clientHeight / 2 + itemRect.height / 2;
    listEl.scrollTop = Math.max(0, targetTop);
    return;
  }

  if (itemTopInList < listEl.scrollTop) {
    listEl.scrollTop = Math.max(0, itemTopInList - 4);
  } else if (itemBottomInList > listEl.scrollTop + listEl.clientHeight) {
    listEl.scrollTop = Math.max(0, itemBottomInList - listEl.clientHeight + 4);
  }
}

export function SearchableSelect({
  id,
  name,
  value,
  options,
  onChange,
  placeholder,
  searchPlaceholder,
  emptyText,
  clearLabel,
  clearable = true,
  clearValue = "",
  disabled = false,
  invalid = false,
  className,
  dropdownClassName,
  minDropdownWidth = 240,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: SearchableSelectProps) {
  const { t } = useI18n();
  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;
  const panelId = `${generatedId}-panel`;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const [openedViaKeyboard, setOpenedViaKeyboard] = useState(false);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const lastInteractionRef = useRef<"keyboard" | "pointer">("pointer");
  const lastCompositionEndAtRef = useRef<number | null>(null);
  const initialCenterPendingRef = useRef(false);

  const useNativePopover = useMemo(() => supportsNativePopover(), []);

  const indexedOptions = useMemo<IndexedOption[]>(
    () =>
      options.map((option) => {
        const labelNorm = option.label.toLowerCase();
        const valueNorm = option.value.toLowerCase();
        const descNorm = option.description?.toLowerCase() ?? "";
        const keywordsNorm = option.keywords?.map((keyword) => keyword.toLowerCase()) ?? [];
        const fields = [labelNorm, valueNorm];
        if (descNorm) {
          fields.push(descNorm);
        }
        for (const keyword of keywordsNorm) {
          if (keyword) {
            fields.push(keyword);
          }
        }
        return {
          option,
          labelNorm,
          valueNorm,
          descNorm,
          keywordsNorm,
          fields,
        };
      }),
    [options]
  );

  const selectedOption = useMemo(
    () => options.find((option) => option.value === value) ?? null,
    [options, value]
  );

  const normalizedQuery = query.trim().toLowerCase();
  const queryTokens = useMemo(
    () => (normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : []),
    [normalizedQuery]
  );

  const filteredOptions = useMemo<SearchableSelectOption[]>(() => {
    if (!normalizedQuery || queryTokens.length === 0) {
      return options.slice();
    }

    const scored: Array<{ option: SearchableSelectOption; score: number; order: number }> = [];
    for (let i = 0; i < indexedOptions.length; i += 1) {
      const item = indexedOptions[i];
      const score = scoreOptionMatch(item, normalizedQuery, queryTokens);
      if (score >= 0) {
        scored.push({ option: item.option, score, order: i });
      }
    }

    scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.order - b.order));
    return scored.map((item) => item.option);
  }, [indexedOptions, normalizedQuery, options, queryTokens]);

  const safeActiveIndex = useMemo(() => {
    if (filteredOptions.length === 0) {
      return -1;
    }
    if (
      activeIndex >= 0 &&
      activeIndex < filteredOptions.length &&
      !filteredOptions[activeIndex]?.disabled
    ) {
      return activeIndex;
    }
    return findNextEnabledIndex(filteredOptions, 0, 1);
  }, [activeIndex, filteredOptions]);

  const effectiveVisibleCount = useMemo(() => {
    const needed = safeActiveIndex >= 0 ? safeActiveIndex + 20 : INITIAL_VISIBLE_COUNT;
    return Math.min(filteredOptions.length, Math.max(visibleCount, needed));
  }, [filteredOptions.length, safeActiveIndex, visibleCount]);

  const visibleOptions = useMemo(
    () => filteredOptions.slice(0, effectiveVisibleCount),
    [effectiveVisibleCount, filteredOptions]
  );

  const resolvedPlaceholder = placeholder ?? t("请选择");
  const resolvedSearchPlaceholder = searchPlaceholder ?? t("输入关键字搜索...");
  const resolvedEmptyText = emptyText ?? t("无匹配选项");
  const resolvedClearLabel = clearLabel ?? t("清空选择");

  const showClearButton = clearable && !disabled && value !== clearValue;
  const displayLabel = selectedOption?.label ?? (value ? value : resolvedPlaceholder);
  const isShowingPlaceholder = !selectedOption && !value;

  const isImeComposing = useCallback((event: ReactKeyboardEvent<HTMLInputElement>): boolean => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return true;
    }
    const lastEnd = lastCompositionEndAtRef.current;
    return lastEnd !== null && Math.abs(event.timeStamp - lastEnd) < 50;
  }, []);

  const closeDropdown = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    setActiveIndex(-1);
    setVisibleCount(INITIAL_VISIBLE_COUNT);
    initialCenterPendingRef.current = false;
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus({ preventScroll: true });
      });
    }
  }, []);

  const openDropdown = useCallback(
    (viaKeyboard: boolean) => {
      if (disabled) {
        return;
      }
      const selectedIdx = options.findIndex((option) => option.value === value && !option.disabled);
      const initialIdx = selectedIdx >= 0 ? selectedIdx : findNextEnabledIndex(options, 0, 1);
      lastInteractionRef.current = viaKeyboard ? "keyboard" : "pointer";
      initialCenterPendingRef.current = selectedIdx >= 0;
      setOpenedViaKeyboard(viaKeyboard);
      setQuery("");
      setActiveIndex(initialIdx);
      setVisibleCount(Math.max(INITIAL_VISIBLE_COUNT, initialIdx + 20));
      setOpen(true);
    },
    [disabled, options, value]
  );

  const selectOption = useCallback(
    (option: SearchableSelectOption) => {
      if (option.disabled) {
        return;
      }
      if (option.value !== value) {
        onChange(option.value);
      }
      closeDropdown(true);
    },
    [closeDropdown, onChange, value]
  );

  const updatePanelPosition = useCallback((): boolean => {
    const triggerEl = triggerRef.current;
    const panelEl = panelRef.current;
    if (!triggerEl || !panelEl) {
      return false;
    }

    const rect = triggerEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const layoutWidth = document.documentElement.clientWidth || window.innerWidth;
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
    const vpWidth = vv ? Math.min(layoutWidth, vv.width) : layoutWidth;
    const vpHeight = vv ? Math.min(layoutHeight, vv.height) : layoutHeight;
    const vpTop = vv?.offsetTop ?? 0;
    const vpLeft = vv?.offsetLeft ?? 0;
    const isMobileSheet = vpWidth <= 640;

    if (isMobileSheet) {
      const panelWidth = Math.max(200, Math.floor(vpWidth - VIEWPORT_MARGIN * 2));
      const panelMaxHeight = Math.max(180, Math.min(380, Math.floor(vpHeight - 24)));

      panelEl.dataset.mobile = "true";
      panelEl.dataset.placement = "bottom";
      panelEl.dataset.align = "start";
      panelEl.style.width = `${panelWidth}px`;
      panelEl.style.left = `${Math.round(vpLeft + VIEWPORT_MARGIN)}px`;
      panelEl.style.top = `${Math.round(vpTop + 12)}px`;
      panelEl.style.bottom = "auto";
      panelEl.style.maxHeight = `${panelMaxHeight}px`;
      return true;
    }

    delete panelEl.dataset.mobile;

    if (rect.bottom < vpTop || rect.top > vpTop + vpHeight) {
      return false;
    }

    const maxAllowedWidth = Math.max(160, vpWidth - VIEWPORT_MARGIN * 2);
    const panelWidth = Math.min(Math.max(rect.width, minDropdownWidth), maxAllowedWidth);

    let left = rect.left;
    let align: "start" | "end" = "start";
    if (left + panelWidth > vpLeft + vpWidth - VIEWPORT_MARGIN) {
      left = rect.right - panelWidth;
      align = "end";
    }
    left = Math.max(vpLeft + VIEWPORT_MARGIN, Math.min(left, vpLeft + vpWidth - panelWidth - VIEWPORT_MARGIN));

    const spaceBelow = vpTop + vpHeight - rect.bottom - PANEL_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - vpTop - PANEL_GAP - VIEWPORT_MARGIN;
    const placement: "bottom" | "top" =
      spaceBelow < MIN_OPEN_BELOW_SPACE && spaceAbove > spaceBelow ? "top" : "bottom";

    const availableSpace = placement === "bottom" ? spaceBelow : spaceAbove;
    const panelMaxHeight = Math.max(140, Math.min(MAX_PANEL_HEIGHT, Math.floor(availableSpace)));

    panelEl.dataset.placement = placement;
    panelEl.dataset.align = align;
    panelEl.style.width = `${Math.round(panelWidth)}px`;
    panelEl.style.left = `${Math.round(left)}px`;
    panelEl.style.maxHeight = `${panelMaxHeight}px`;

    if (placement === "bottom") {
      panelEl.style.top = `${Math.round(rect.bottom + PANEL_GAP)}px`;
      panelEl.style.bottom = "auto";
    } else {
      panelEl.style.top = "auto";
      panelEl.style.bottom = `${Math.round(window.innerHeight - rect.top + PANEL_GAP)}px`;
    }

    return true;
  }, [minDropdownWidth]);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }

    const panelEl = panelRef.current;
    if (!panelEl) {
      return;
    }

    updatePanelPosition();

    if (useNativePopover && typeof panelEl.showPopover === "function") {
      try {
        if (!panelEl.matches(":popover-open")) {
          panelEl.showPopover();
        }
      } catch {
        // Fallback to fixed portal positioning if popover invocation fails.
      }
    }

    if (initialCenterPendingRef.current) {
      const selectedEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (selectedEl) {
        initialCenterPendingRef.current = false;
        scrollOptionIntoListbox(listRef.current, selectedEl, true);
      }
    }

    searchInputRef.current?.focus({ preventScroll: true });

    return () => {
      if (useNativePopover && typeof panelEl.hidePopover === "function") {
        try {
          if (panelEl.matches(":popover-open")) {
            panelEl.hidePopover();
          }
        } catch {
          // Ignore teardown errors when node is already hidden or detached.
        }
      }
    };
  }, [open, updatePanelPosition, useNativePopover]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (wrapperRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      if (id && target instanceof Element) {
        const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id.replace(/["\\]/g, "\\$&");
        if (target.closest(`label[for="${escapedId}"]`)) {
          return;
        }
      }
      closeDropdown(false);
    };

    let rafId: number | null = null;
    const scheduleReposition = () => {
      if (rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const visible = updatePanelPosition();
        if (!visible) {
          closeDropdown(false);
        }
      });
    };

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && panelRef.current?.contains(target)) {
        return;
      }
      scheduleReposition();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", scheduleReposition);
    window.visualViewport?.addEventListener("resize", scheduleReposition);
    window.visualViewport?.addEventListener("scroll", scheduleReposition);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", scheduleReposition);
      window.visualViewport?.removeEventListener("resize", scheduleReposition);
      window.visualViewport?.removeEventListener("scroll", scheduleReposition);
    };
  }, [closeDropdown, id, open, updatePanelPosition]);

  useEffect(() => {
    if (!open || safeActiveIndex < 0) {
      return;
    }
    const optionEl = listRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${safeActiveIndex}"]`
    );
    if (!optionEl) {
      return;
    }
    if (initialCenterPendingRef.current) {
      initialCenterPendingRef.current = false;
      scrollOptionIntoListbox(listRef.current, optionEl, true);
      return;
    }
    if (lastInteractionRef.current === "keyboard") {
      scrollOptionIntoListbox(listRef.current, optionEl, false);
    }
  }, [open, safeActiveIndex, visibleOptions.length]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) {
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Enter" ||
      event.key === " "
    ) {
      event.preventDefault();
      if (open) {
        closeDropdown(true);
      } else {
        openDropdown(true);
      }
    }
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      if (isImeComposing(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeDropdown(true);
      return;
    }

    if (event.key === "Tab") {
      closeDropdown(true);
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      lastInteractionRef.current = "keyboard";
      if (filteredOptions.length === 0) {
        return;
      }
      const start = safeActiveIndex < 0 ? 0 : (safeActiveIndex + 1) % filteredOptions.length;
      setActiveIndex(findNextEnabledIndex(filteredOptions, start, 1));
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      lastInteractionRef.current = "keyboard";
      if (filteredOptions.length === 0) {
        return;
      }
      const start =
        safeActiveIndex < 0
          ? filteredOptions.length - 1
          : (safeActiveIndex - 1 + filteredOptions.length) % filteredOptions.length;
      setActiveIndex(findNextEnabledIndex(filteredOptions, start, -1));
      return;
    }

    if (event.key === "PageDown") {
      event.preventDefault();
      lastInteractionRef.current = "keyboard";
      if (filteredOptions.length === 0) {
        return;
      }
      const target = Math.min(
        filteredOptions.length - 1,
        Math.max(0, safeActiveIndex) + PAGE_JUMP_STEP
      );
      setActiveIndex(findNextEnabledIndex(filteredOptions, target, 1));
      return;
    }

    if (event.key === "PageUp") {
      event.preventDefault();
      lastInteractionRef.current = "keyboard";
      if (filteredOptions.length === 0) {
        return;
      }
      const target = Math.max(0, (safeActiveIndex < 0 ? 0 : safeActiveIndex) - PAGE_JUMP_STEP);
      setActiveIndex(findNextEnabledIndex(filteredOptions, target, -1));
      return;
    }

    if (event.key === "Enter") {
      if (isImeComposing(event)) {
        return;
      }
      event.preventDefault();
      if (safeActiveIndex >= 0 && safeActiveIndex < filteredOptions.length) {
        selectOption(filteredOptions[safeActiveIndex]);
      }
    }
  };

  const handleListScroll = (event: ReactUIEvent<HTMLUListElement>) => {
    const el = event.currentTarget;
    if (
      effectiveVisibleCount < filteredOptions.length &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 160
    ) {
      setVisibleCount((prev) => Math.min(filteredOptions.length, prev + VISIBLE_COUNT_STEP));
    }
  };

  const activeOptionDomId =
    open && safeActiveIndex >= 0 ? `${listboxId}-opt-${safeActiveIndex}` : undefined;

  const panelContent = open ? (
    <div
      ref={panelRef}
      id={panelId}
      popover={useNativePopover ? "manual" : undefined}
      data-instant={openedViaKeyboard ? "true" : undefined}
      className={cn("searchable-select-panel", dropdownClassName)}
    >
      <div className="searchable-select-search-wrap">
        <Search size={14} className="searchable-select-search-icon" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionDomId}
          aria-label={resolvedSearchPlaceholder}
          className="searchable-select-search-input"
          value={query}
          placeholder={resolvedSearchPlaceholder}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="search"
          onCompositionEnd={(event) => {
            lastCompositionEndAtRef.current = event.timeStamp;
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
            setVisibleCount(INITIAL_VISIBLE_COUNT);
            if (listRef.current) {
              listRef.current.scrollTop = 0;
            }
          }}
          onKeyDown={handleSearchKeyDown}
        />
        {normalizedQuery ? (
          <span className="searchable-select-count">
            {filteredOptions.length}/{options.length}
          </span>
        ) : null}
        {query ? (
          <button
            type="button"
            className="searchable-select-search-clear"
            aria-label={t("清空搜索")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery("");
              setActiveIndex(0);
              setVisibleCount(INITIAL_VISIBLE_COUNT);
              if (listRef.current) {
                listRef.current.scrollTop = 0;
              }
              searchInputRef.current?.focus({ preventScroll: true });
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="searchable-select-mobile-close"
          aria-label={t("关闭")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => closeDropdown(true)}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <ul
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel ?? (ariaLabelledBy ? undefined : t("选项列表"))}
        aria-labelledby={ariaLabelledBy}
        className="searchable-select-list"
        onScroll={handleListScroll}
      >
        {visibleOptions.length === 0 ? (
          <li className="searchable-select-empty" role="presentation">
            {resolvedEmptyText}
          </li>
        ) : (
          visibleOptions.map((option, index) => {
            const isSelected = option.value === value;
            const isActive = index === safeActiveIndex;
            return (
              <li
                key={`${option.value}-${index}`}
                id={`${listboxId}-opt-${index}`}
                data-option-index={index}
                role="option"
                aria-selected={isSelected}
                aria-disabled={option.disabled || undefined}
                className={cn(
                  "searchable-select-option",
                  isActive && "searchable-select-option-active",
                  isSelected && "searchable-select-option-selected",
                  option.disabled && "searchable-select-option-disabled"
                )}
                onMouseMove={() => {
                  if (option.disabled) {
                    return;
                  }
                  if (lastInteractionRef.current !== "pointer" || activeIndex !== index) {
                    lastInteractionRef.current = "pointer";
                    setActiveIndex(index);
                  }
                }}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => selectOption(option)}
              >
                <span className="searchable-select-option-main">
                  <span className="searchable-select-option-label" title={option.label}>
                    {renderHighlightedText(option.label, queryTokens)}
                  </span>
                  {option.description ? (
                    <span className="searchable-select-option-desc" title={option.description}>
                      {renderHighlightedText(option.description, queryTokens)}
                    </span>
                  ) : null}
                </span>
                <span className="searchable-select-option-side">
                  {option.meta ? (
                    <span className="searchable-select-option-meta">{option.meta}</span>
                  ) : null}
                  {isSelected ? (
                    <Check size={14} className="searchable-select-check" aria-hidden="true" />
                  ) : null}
                </span>
              </li>
            );
          })
        )}
      </ul>
    </div>
  ) : null;

  return (
    <div ref={wrapperRef} className="searchable-select">
      {name ? <input type="hidden" name={name} value={value} /> : null}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className={cn(
          "select",
          "searchable-select-trigger",
          showClearButton && "searchable-select-trigger-clearable",
          invalid && "input-invalid",
          className
        )}
        onClick={() => {
          if (open) {
            closeDropdown(true);
          } else {
            openDropdown(false);
          }
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span
          className={cn(
            "searchable-select-value",
            isShowingPlaceholder && "searchable-select-placeholder"
          )}
          title={selectedOption?.label ?? (value || undefined)}
        >
          {displayLabel}
        </span>
      </button>

      {showClearButton ? (
        <button
          type="button"
          className="searchable-select-clear"
          aria-label={resolvedClearLabel}
          title={resolvedClearLabel}
          onClick={(event) => {
            event.stopPropagation();
            onChange(clearValue);
            if (open) {
              closeDropdown(true);
            } else {
              triggerRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      ) : null}

      <span
        className={cn(
          "searchable-select-chevron",
          open && "searchable-select-chevron-open"
        )}
        aria-hidden="true"
      >
        <ChevronDown size={14} />
      </span>

      {panelContent && typeof document !== "undefined"
        ? createPortal(panelContent, document.body)
        : null}
    </div>
  );
}
