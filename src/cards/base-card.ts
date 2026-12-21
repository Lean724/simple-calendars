import { LitElement, html, nothing, type TemplateResult } from 'lit';
import { property, state } from 'lit/decorators.js';
import {
  DEFAULT_CALENDAR_COLORS,
  EDITOR_TAG,
  TRANSLATIONS,
  getLocaleTag,
  resolveLanguage,
  type TranslationStrings,
} from '../constants';
import {
  clearCalendarCache,
  fetchMultiCalendarEvents,
  normalizeEntities,
} from '../services/calendar-service';
import { computeCardSurfaceStyle, sharedCardStyles } from '../styles/shared-styles';
import type {
  BaseCalendarCardConfig,
  CalendarEntityConfig,
  CalendarEvent,
  HomeAssistant,
  NormalizedCalendarEntity,
  SupportedLanguage,
} from '../types';
import {
  type DayEventFilterOptions,
  filterAndOrderDayEvents,
  formatDayColParts,
  formatTimeMinimal,
  getEventProgressInfo,
  getEventsForDay,
  isSameDay,
  startOfDay,
} from '../utils/date-utils';
import {
  ActionGestureController,
  type ActionTargetConfig,
  type ActionTrigger,
  fireHassAction,
  hasAction,
  hasAnyAction,
  isInteractiveTarget,
} from '../utils/action-gesture-controller';
import '../components/calendar-header';
import '../components/event-dialog';

export function buildStubEntities(hass?: HomeAssistant): CalendarEntityConfig[] {
  const calendarIds = Object.keys(hass?.states || {})
    .filter((id) => id.startsWith('calendar.'))
    .slice(0, 3);

  if (calendarIds.length > 0) {
    return calendarIds.map((entityId, idx) => {
      const stateObj = hass?.states?.[entityId];
      const friendly =
        typeof stateObj?.attributes?.friendly_name === 'string'
          ? stateObj.attributes.friendly_name
          : undefined;
      const icon =
        typeof stateObj?.attributes?.icon === 'string'
          ? stateObj.attributes.icon
          : 'mdi:calendar';
      return {
        entity: entityId,
        name: friendly,
        color: DEFAULT_CALENDAR_COLORS[idx % DEFAULT_CALENDAR_COLORS.length],
        icon,
      };
    });
  }

  return [
    {
      entity: 'calendar.personal',
      name: 'Personal',
      color: DEFAULT_CALENDAR_COLORS[0],
      icon: 'mdi:calendar-account',
    },
    {
      entity: 'calendar.trabajo',
      name: 'Trabajo',
      color: DEFAULT_CALENDAR_COLORS[1],
      icon: 'mdi:briefcase-outline',
    },
  ];
}

export abstract class BaseCalendarCard<
  TConfig extends BaseCalendarCardConfig,
> extends LitElement {
  @property({ attribute: false }) public hass?: HomeAssistant;

  @state() protected _config!: TConfig;
  @state() protected _anchorDate: Date = startOfDay(new Date());
  @state() protected _events: CalendarEvent[] = [];
  @state() protected _loading = false;
  @state() protected _failedEntities: string[] = [];
  @state() protected _hiddenEntities: Set<string> = new Set();
  @state() protected _selectedEvent: CalendarEvent | null = null;
  @state() protected _selectedDayDate: Date | null = null;
  @state() protected _currentNow: Date = new Date();

  private _lastFetchKey = '';
  private _fetchRequestId = 0;
  private _tickerId?: number;
  private _gestures = new ActionGestureController();

  public connectedCallback(): void {
    super.connectedCallback();
    const prevNow = this._currentNow;
    const now = new Date();
    this._currentNow = now;
    this.handleDayRollover(prevNow, now);
    this._tickerId = window.setInterval(() => {
      const tickPrev = this._currentNow;
      const tickNow = new Date();
      this._currentNow = tickNow;
      this.handleDayRollover(tickPrev, tickNow);
    }, 30_000);
  }

  protected autoFollowToday(): boolean {
    return false;
  }

  protected handleDayRollover(prevNow: Date, now: Date): void {
    if (this.autoFollowToday() && !isSameDay(this._anchorDate, now)) {
      this._anchorDate = startOfDay(now);
      return;
    }
    if (!isSameDay(prevNow, now) && isSameDay(this._anchorDate, prevNow)) {
      this._anchorDate = startOfDay(now);
    }
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this._tickerId !== undefined) {
      window.clearInterval(this._tickerId);
      this._tickerId = undefined;
    }
    this._gestures.destroy();
  }

  public static async getConfigElement(): Promise<HTMLElement> {
    try {
      const win = window as unknown as {
        loadCardHelpers?: () => Promise<{
          createCardElement: (cfg: Record<string, unknown>) => Promise<{
            constructor?: { getConfigElement?: () => Promise<unknown> };
          }>;
        }>;
      };
      const helpers = await win.loadCardHelpers?.();
      if (helpers && !customElements.get('ha-selector')) {
        const card = await helpers.createCardElement({ type: 'entities', entities: [] });
        await card?.constructor?.getConfigElement?.();
      }
    } catch {
      // Safe fallback outside Home Assistant
    }
    return document.createElement(EDITOR_TAG);
  }

  public setConfig(config: TConfig): void {
    if (!config) {
      throw new Error('Invalid configuration');
    }
    this._config = {
      first_day_of_week: 1,
      ...config,
    };

    const normalized = normalizeEntities(this._config, this.hass);
    this._hiddenEntities = new Set(
      normalized.filter((e) => e.hidden).map((e) => e.entity),
    );
    this._lastFetchKey = '';
  }

  protected updated(changedProps: Map<string, unknown>): void {
    super.updated(changedProps);

    if (!this._config || !this.hass) return;

    if (
      changedProps.has('_config') ||
      changedProps.has('hass') ||
      changedProps.has('_anchorDate')
    ) {
      this._triggerFetchIfNeeded(false);
    }
  }

  protected getFirstDayOfWeek(): number {
    const val = this._config?.first_day_of_week;
    return typeof val === 'number' && !Number.isNaN(val) ? val : 1;
  }

  protected useSharedHeader(): boolean {
    return this._config?.show_header !== false;
  }

  protected isMinimalSurface(): boolean {
    return false;
  }

  protected isCompactHeader(): boolean {
    return false;
  }

  protected showHeaderNavigation(): boolean {
    return this._config?.show_navigation !== false;
  }

  protected isUppercaseHeader(): boolean {
    return false;
  }

  protected shouldDimCompletedEvents(): boolean {
    return this._config?.dim_completed_events !== false;
  }

  protected getDayFilterOptions(): DayEventFilterOptions {
    return {
      showAllDay: this._config?.show_all_day_events !== false,
      allDayPosition: this._config?.all_day_position === 'bottom' ? 'bottom' : 'top',
      showCompleted: this._config?.show_completed_events !== false,
      now: this._currentNow,
    };
  }

  protected abstract getFetchRange(): { start: Date; end: Date };
  protected abstract getPeriodLabel(locale: string): string;
  protected abstract navigatePrev(): void;
  protected abstract navigateNext(): void;
  protected abstract navigateToday(): void;

  protected abstract renderCalendarBody(
    visibleEvents: CalendarEvent[],
    entities: NormalizedCalendarEntity[],
    locale: string,
    lang: SupportedLanguage,
    strings: TranslationStrings,
  ): TemplateResult;

  protected renderMinimalDayBlock(
    dayDate: Date,
    dayEvents: CalendarEvent[],
    locale: string,
    strings: TranslationStrings,
    showProgressBar = true,
  ): TemplateResult {
    const dateParts = formatDayColParts(dayDate, locale);
    const useEntityColor = Boolean(this._config?.use_entity_color);
    const showCurrentDayCol = this._config?.show_current_day !== false;
    const dimCompleted = this.shouldDimCompletedEvents();
    const filteredEvents = filterAndOrderDayEvents(
      dayEvents,
      this.getDayFilterOptions(),
    );
    const emptyText = isSameDay(dayDate, this._currentNow)
      ? strings.noEvents
      : strings.noEventsDay;

    return html`
      <div class="min-day-row">
        ${showCurrentDayCol
          ? html`
              <div class="min-date-col">
                <span class="min-date-day">${dateParts.weekdayDay}</span>
                <span class="min-date-month">${dateParts.month}</span>
              </div>
            `
          : nothing}

        <div class="min-events-col">
          ${filteredEvents.length === 0
            ? html`<div class="min-empty-text">${emptyText}</div>`
            : filteredEvents.map((ev) => {
                const progress = getEventProgressInfo(
                  ev,
                  this._currentNow,
                  strings,
                );
                const isPastDimmed = dimCompleted && progress.isPast;
                const timeText = ev.allDay
                  ? strings.allDay
                  : `${formatTimeMinimal(ev.start)} - ${formatTimeMinimal(ev.end)}`;
                const accentStyle = useEntityColor
                  ? `--min-ev-accent: ${ev.color};`
                  : '';
                const displayTitle =
                  ev.summary && ev.summary !== '(Sin título)'
                    ? ev.summary
                    : ev.calendarName;

                return html`
                  <button
                    type="button"
                    class="min-event-item ${isPastDimmed ? 'is-past' : ''}"
                    style=${accentStyle}
                    @click=${(e: Event) => {
                      e.stopPropagation();
                      this._selectedEvent = ev;
                    }}
                  >
                    <div class="min-event-top">
                      <div class="min-event-title-wrap">
                        <ha-icon class="min-event-icon" .icon=${ev.icon}></ha-icon>
                        <span class="min-event-title">${displayTitle}</span>
                      </div>
                      <span class="min-event-time">${timeText}</span>
                    </div>

                    <div class="min-event-sub">
                      <span class="min-event-duration">${progress.label}</span>
                      ${showProgressBar
                        ? html`
                            <div
                              class="min-progress-track"
                              role="progressbar"
                              aria-valuenow=${Math.round(progress.progressPct)}
                              aria-valuemin="0"
                              aria-valuemax="100"
                            >
                              <div
                                class="min-progress-fill"
                                style="width: ${progress.progressPct}%;"
                              ></div>
                            </div>
                          `
                        : nothing}
                    </div>
                  </button>
                `;
              })}
        </div>
      </div>
    `;
  }

  private _triggerFetchIfNeeded(forceRefresh: boolean): void {
    if (!this.hass || !this._config) return;
    const entities = normalizeEntities(this._config, this.hass);
    if (entities.length === 0) {
      this._events = [];
      this._failedEntities = [];
      this._lastFetchKey = '';
      return;
    }

    const { start, end } = this.getFetchRange();
    const entitiesSig = entities
      .map((e) => `${e.entity}|${e.name}|${e.color}|${e.icon}`)
      .join(';');
    const fetchKey = `${entitiesSig}::${start.toISOString()}::${end.toISOString()}`;

    if (!forceRefresh && fetchKey === this._lastFetchKey) {
      return;
    }

    this._lastFetchKey = fetchKey;
    void this._loadEvents(entities, start, end, forceRefresh);
  }

  private async _loadEvents(
    entities: NormalizedCalendarEntity[],
    start: Date,
    end: Date,
    forceRefresh: boolean,
  ): Promise<void> {
    if (!this.hass) return;
    const reqId = ++this._fetchRequestId;
    this._loading = true;

    try {
      const result = await fetchMultiCalendarEvents(
        this.hass,
        entities,
        start,
        end,
        forceRefresh,
      );
      if (reqId !== this._fetchRequestId) return;
      this._events = result.events;
      this._failedEntities = result.failedEntities;
    } catch {
      if (reqId !== this._fetchRequestId) return;
      this._failedEntities = entities.map((e) => e.entity);
    } finally {
      if (reqId === this._fetchRequestId) {
        this._loading = false;
      }
    }
  }

  protected _handleRefresh(): void {
    clearCalendarCache();
    this._triggerFetchIfNeeded(true);
  }

  protected _handleToggleEntity(e: CustomEvent<{ entity: string }>): void {
    const entityId = e.detail?.entity;
    if (!entityId) return;
    const next = new Set(this._hiddenEntities);
    if (next.has(entityId)) {
      next.delete(entityId);
    } else {
      next.add(entityId);
    }
    this._hiddenEntities = next;
  }

  protected _handleEventClick(e: CustomEvent<{ event: CalendarEvent }>): void {
    this._selectedEvent = e.detail?.event || null;
  }

  protected _handleDialogClose(): void {
    this._selectedEvent = null;
    this._selectedDayDate = null;
  }

  protected _handleSelectEventFromDay(e: CustomEvent<{ event: CalendarEvent }>): void {
    this._selectedEvent = e.detail?.event || null;
  }

  protected _getDayDialogEvents(visibleEvents: CalendarEvent[]): CalendarEvent[] {
    if (!this._selectedDayDate) return [];
    return getEventsForDay(
      visibleEvents,
      this._selectedDayDate,
      this.getDayFilterOptions(),
    );
  }

  private _getCardActionConfig(entities: NormalizedCalendarEntity[]): ActionTargetConfig {
    return {
      entity: entities[0]?.entity,
      tap_action: this._config?.tap_action ?? { action: 'none' },
      double_tap_action: this._config?.double_tap_action ?? { action: 'none' },
      hold_action: this._config?.hold_action ?? { action: 'none' },
    };
  }

  private _dispatchCardAction(
    entities: NormalizedCalendarEntity[],
    action: ActionTrigger,
  ): void {
    fireHassAction(this, this._getCardActionConfig(entities), action);
  }

  private _handleCardPointerDown(
    ev: PointerEvent,
    entities: NormalizedCalendarEntity[],
  ): void {
    if (isInteractiveTarget(ev)) return;
    const cfg = this._getCardActionConfig(entities);
    if (!hasAnyAction(cfg)) return;
    this._gestures.handlePointerDown(ev, 'card', cfg, (action) =>
      this._dispatchCardAction(entities, action),
    );
  }

  private _handleCardPointerMove(ev: PointerEvent): void {
    this._gestures.handlePointerMove(ev, 'card');
  }

  private _handleCardPointerUp(
    ev: PointerEvent,
    entities: NormalizedCalendarEntity[],
  ): void {
    if (isInteractiveTarget(ev)) {
      this._gestures.handlePointerCancel('card');
      return;
    }
    const cfg = this._getCardActionConfig(entities);
    if (!hasAnyAction(cfg)) return;
    this._gestures.handlePointerUp(ev, 'card', cfg, (action) =>
      this._dispatchCardAction(entities, action),
    );
  }

  private _handleCardPointerCancel(): void {
    this._gestures.handlePointerCancel('card');
  }

  private _handleCardContextMenu(
    ev: Event,
    entities: NormalizedCalendarEntity[],
  ): void {
    if (isInteractiveTarget(ev)) return;
    this._gestures.handleContextMenu(ev, 'card', this._getCardActionConfig(entities));
  }

  private _handleCardKeyDown(
    ev: KeyboardEvent,
    entities: NormalizedCalendarEntity[],
  ): void {
    if (isInteractiveTarget(ev)) return;
    const cfg = this._getCardActionConfig(entities);
    if (!hasAction(cfg.tap_action)) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      this._dispatchCardAction(entities, 'tap');
    }
  }

  protected render() {
    if (!this._config) return nothing;

    const lang = resolveLanguage(this._config.language, this.hass);
    const locale = getLocaleTag(lang, this.hass);
    const strings = TRANSLATIONS[lang];
    const entities = normalizeEntities(this._config, this.hass);
    const visibleEvents = this._events.filter(
      (ev) => !this._hiddenEntities.has(ev.calendarEntity),
    );
    const showHeader = this.useSharedHeader();
    const showToggles = this._config.show_entity_toggles !== false;
    const minimal = this.isMinimalSurface();
    const surface = computeCardSurfaceStyle(this._config);
    const cardActionCfg = this._getCardActionConfig(entities);
    const isCardInteractive = hasAnyAction(cardActionCfg);
    const cardStyle = isCardInteractive
      ? `${surface.style}${surface.style ? ';' : ''}cursor:pointer;`
      : surface.style;

    return html`
      <ha-card
        class=${surface.className}
        style=${cardStyle}
        tabindex=${isCardInteractive ? '0' : nothing}
        role=${isCardInteractive ? 'button' : nothing}
        @pointerdown=${isCardInteractive ? (e: PointerEvent) => this._handleCardPointerDown(e, entities) : nothing}
        @pointermove=${isCardInteractive ? (e: PointerEvent) => this._handleCardPointerMove(e) : nothing}
        @pointerup=${isCardInteractive ? (e: PointerEvent) => this._handleCardPointerUp(e, entities) : nothing}
        @pointercancel=${isCardInteractive ? () => this._handleCardPointerCancel() : nothing}
        @contextmenu=${isCardInteractive ? (e: Event) => this._handleCardContextMenu(e, entities) : nothing}
        @keydown=${isCardInteractive ? (e: KeyboardEvent) => this._handleCardKeyDown(e, entities) : nothing}
      >
        ${!minimal || this._loading
          ? html`<div class="loading-bar ${this._loading ? 'active' : ''}"></div>`
          : nothing}

        ${showHeader
          ? html`
              <ha-calendar-shared-header
                .cardTitle=${this._config.title || ''}
                .periodLabel=${this.getPeriodLabel(locale)}
                .entities=${entities}
                .hiddenEntities=${this._hiddenEntities}
                .showEntityToggles=${showToggles}
                .showNavigation=${this.showHeaderNavigation()}
                .uppercasePeriod=${this.isUppercaseHeader()}
                .loading=${this._loading}
                .compact=${this.isCompactHeader()}
                .strings=${strings}
                @cal-prev=${() => this.navigatePrev()}
                @cal-today=${() => this.navigateToday()}
                @cal-next=${() => this.navigateNext()}
                @cal-refresh=${() => this._handleRefresh()}
                @cal-toggle-entity=${this._handleToggleEntity}
              ></ha-calendar-shared-header>
            `
          : nothing}

        ${this._failedEntities.length > 0
          ? html`
              <div class="status-banner" role="status">
                <ha-icon icon="mdi:alert-circle-outline"></ha-icon>
                <span>
                  ${strings.errorLoading}: ${this._failedEntities.join(', ')}
                </span>
              </div>
            `
          : nothing}

        ${entities.length === 0
          ? html`
              <div class="empty-state">
                <ha-icon icon="mdi:calendar-blank-multiple"></ha-icon>
                <div class="empty-state-title">${strings.noCalendars}</div>
                <div class="empty-state-hint">${strings.noCalendarsHint}</div>
              </div>
            `
          : html`
              <div
                class="card-content-wrap ${minimal ? 'minimal-pad' : ''}"
                @cal-event-click=${this._handleEventClick}
              >
                ${this.renderCalendarBody(
                  visibleEvents,
                  entities,
                  locale,
                  lang,
                  strings,
                )}
              </div>
            `}
      </ha-card>

      <ha-calendar-event-dialog
        .event=${this._selectedEvent}
        .dayDate=${this._selectedDayDate}
        .dayEvents=${this._getDayDialogEvents(visibleEvents)}
        .dimCompletedEvents=${this.shouldDimCompletedEvents()}
        .now=${this._currentNow}
        .locale=${locale}
        .lang=${lang}
        .strings=${strings}
        @cal-dialog-close=${this._handleDialogClose}
        @cal-select-event=${this._handleSelectEventFromDay}
      ></ha-calendar-event-dialog>
    `;
  }

  static styles = [sharedCardStyles];
}
