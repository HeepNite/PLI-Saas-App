// @vitest-environment jsdom

import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import StaffStudentsBoardPanel, {
  type StaffStudentsBoardPanelProps,
  type TerminalPinAlert,
} from "@/components/front/staff/StaffStudentsBoardPanel"
import { buildStaffStudentsBoardPanelProps } from "@/components/front/staff/buildStaffStudentsBoardPanelProps"
import type { StudentProfileCard } from "@/components/front/staff/historyCardAggregates"
import type { PaymentRow } from "@/components/front/staff/staffAdminTypes"

const testGlobal = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}

testGlobal.IS_REACT_ACT_ENVIRONMENT = true

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const sampleAlert: TerminalPinAlert = {
  terminalId: "terminal-1",
  terminalName: "Front Desk",
  terminalLocation: "Lobby",
  severity: "warning",
  label: "Watch list",
  message: "Multiple PIN misses detected.",
  blockedUntil: null,
  missCount: 4,
}

const createProfileCard = (overrides: Partial<StudentProfileCard> = {}): StudentProfileCard => ({
  source: "profile",
  key: "student-1",
  userId: "user-1",
  displayName: "Test Student",
  email: "student@example.com",
  phone: null,
  avatarUrl: null,
  registeredAt: "2024-01-01T00:00:00.000Z",
  checkInStatus: "none",
  latestClassAttended: null,
  latestCheckInAt: null,
  lastPayment: null,
  lastCourse: null,
  paymentStatus: null,
  activePackage: null,
  remainingCredits: null,
  outstandingBalance: null,
  pinStatus: "none",
  cashSettlement: null,
  pendingSettlement: null,
  pointsBalance: 0,
  ...overrides,
})

const createPaymentRow = (overrides: Partial<PaymentRow> = {}): PaymentRow => ({
  id: "payment-1",
  userId: "user-1",
  courseSlug: "bjj-fundamentals",
  courseTitle: "BJJ Fundamentals",
  customerName: "Test Student",
  customerEmail: "student@example.com",
  customerPhone: "",
  customerAvatarUrl: null,
  packageId: null,
  serviceId: null,
  paymentChannel: "cash",
  purchaseCategory: "dropin",
  amount: 2000,
  currency: "usd",
  paymentStatus: "pending",
  settlementStatus: "pending",
  settlementNote: "",
  settledAt: null,
  createdAt: "2026-05-26T12:00:00.000Z",
  updatedAt: "2026-05-26T12:00:00.000Z",
  classDate: "2026-05-26",
  classTime: "18:00",
  classStartsAt: "2026-05-26T22:00:00.000Z",
  location: null,
  pointsBalance: 0,
  pointsHistory: [],
  classPaid: false,
  attendanceId: null,
  checkInStatus: "none",
  checkInAt: null,
  checkedOutAt: null,
  activePackage: null,
  studentPin: {
    enabled: true,
    enrolled: false,
    locked: false,
    needsEnrollment: true,
    permanentStatus: null,
    provisionalActive: false,
    provisionalExpiresAt: null,
  },
  packageClassNumber: null,
  completedClassesTotal: 0,
  packageClassesUsedTotal: 0,
  outstandingBalance: null,
  ...overrides,
})

const createControls = (): StaffStudentsBoardPanelProps["controls"] => ({
  studentsSummary: {
    totalStudents: 0,
    totalRevenueCents: 0,
    pendingByContext: 0,
    paidStudents: 0,
    checkedInStudents: 0,
    verifyCount: 0,
    verifyAmountCents: 0,
  },
  paymentCategoryFilter: "all",
  onPaymentCategoryChange: vi.fn(),
  studentSearchQuery: "",
  setStudentSearchQuery: vi.fn(),
  isGlobalSearchLoading: false,
  isHistorySearchLoading: false,
  globalSearchError: null,
  paymentsFilter: "all",
  setPaymentsFilter: vi.fn(),
  isHistoryMode: false,
  historyFrom: "",
  historyTo: "",
  onHistoryRangeChange: vi.fn(),
  todayDateIso: "2026-05-26",
  historyReadableRange: "",
  historyClassKey: "",
  setHistoryClassKey: vi.fn(),
  historyClassOptions: [],
  historyPaymentMethodFilter: "all",
  setHistoryPaymentMethodFilter: vi.fn(),
  historyAttendanceFilter: "all",
  setHistoryAttendanceFilter: vi.fn(),
  historyDerivedStats: {
    studentCount: 0,
    paidCount: 0,
    pendingCount: 0,
    totalCollected: 0,
    checkedInCount: 0,
    packages: 0,
    dropIn: 0,
  },
  isCollectedOrdering: false,
  activateCollectedOrdering: vi.fn(),
  deactivateCollectedOrdering: vi.fn(),
  filteredStudentCardsLength: 0,
  visiblePaymentIds: [],
  selectPaymentIds: vi.fn(),
  clearSelectedPayments: vi.fn(),
  selectedFilteredPaymentIdsLength: 0,
  cashSelectedCount: 0,
  paymentsBulkBusyAction: null,
  selectedPaymentIds: [],
  onSettlementBulkUpdate: vi.fn(),
  hasGlobalSearchResults: false,
})

const createBuildInput = (
  staffDirectoryAdmin: Partial<Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["staffDirectoryAdmin"]>,
): Parameters<typeof buildStaffStudentsBoardPanelProps>[0] => ({
  isStudentsView: true,
  currentRole: "staff",
  currentCategory: null,
  studentSearchQuery: "",
  setStudentSearchQuery: vi.fn(),
  portalShellAdmin: {
    nowTs: Date.parse("2026-05-26T12:00:00.000Z"),
    canManageClerkSync: true,
    canOperateStudentPins: false,
  } as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["portalShellAdmin"],
  staffDirectoryAdmin: {
    clerkSyncHealth: null,
    clerkSyncLoading: false,
    clerkSyncRepairing: false,
    clerkSyncError: null,
    directoryStatusMessage: null,
    clerkSyncMessage: null,
    clerkSyncUserBusyId: null,
    clerkMismatchByUserId: new Map(),
    fetchClerkSyncHealth: vi.fn(),
    repairClerkSync: vi.fn(),
    syncClerkUser: vi.fn(),
    ...staffDirectoryAdmin,
  } as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["staffDirectoryAdmin"],
  paymentsAdmin: {
    paymentsLoading: false,
    paymentsFilter: "all",
    paymentCategoryFilter: "all",
    isHistoryMode: false,
    historyFrom: "",
    historyTo: "",
    historyPaymentMethodFilter: "all",
    historyAttendanceFilter: "all",
    historyClassKey: "",
    historyClassOptions: [],
    isHistorySearchLoading: false,
    selectedPaymentIds: [],
    paymentsBulkBusyAction: null,
    paymentHistoryStudentId: null,
    attendanceHistoryStudentId: null,
    setPaymentsFilter: vi.fn(),
    setHistoryFrom: vi.fn(),
    setHistoryTo: vi.fn(),
    setHistoryPaymentMethodFilter: vi.fn(),
    setHistoryAttendanceFilter: vi.fn(),
    setHistoryClassKey: vi.fn(),
    setPaymentHistoryAnchor: vi.fn(),
    setPaymentHistoryStudentId: vi.fn(),
    setAttendanceHistoryAnchor: vi.fn(),
    setAttendanceHistoryStudentId: vi.fn(),
    setAuditHistoryAnchor: vi.fn(),
    setAuditHistoryStudentId: vi.fn(),
    setAuditHistoryStudentName: vi.fn(),
    handlePaymentCategoryChange: vi.fn(),
    selectPaymentIds: vi.fn(),
    deselectPaymentIds: vi.fn(),
    clearSelectedPayments: vi.fn(),
  } as unknown as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["paymentsAdmin"],
  pinAdmin: {
    prioritizedTerminalPinAlerts: [],
    hasAnyTerminalPinAlerts: false,
    refreshPaymentsBoard: vi.fn(),
    openStudentPinModal: vi.fn(),
    openStudentPinModalForProfile: vi.fn(),
  } as unknown as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["pinAdmin"],
  studentsBoardAdmin: {
    currentPage: 1,
    setCurrentPage: vi.fn(),
    filteredStudentCards: [],
    searchResultCards: null,
    isGlobalSearchLoading: false,
    globalSearchError: null,
    handleSettlementBulkUpdate: vi.fn(),
    cardContext: "daily",
    cardVariant: createProps().cards.cardVariant,
    totalPages: 1,
    displayedStudentCards: [],
    visiblePaymentIds: [],
    selectedFilteredPaymentIds: [],
    cashSelectedCount: 0,
    historyDerivedStats: createControls().historyDerivedStats,
    studentsSummary: createControls().studentsSummary,
    todayDateIso: "2026-05-26",
    historyReadableRange: "",
    shouldPreservePaymentBoard: false,
  } as unknown as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["studentsBoardAdmin"],
  studentAuditAdmin: {
    usersWithAuditEntries: new Set<string>(),
    openOverrideModal: vi.fn(),
  } as unknown as Parameters<typeof buildStaffStudentsBoardPanelProps>[0]["studentAuditAdmin"],
  formatMoney: (cents) => `$${(cents / 100).toFixed(2)}`,
})

const createProps = (
  overrides: Partial<StaffStudentsBoardPanelProps> = {},
): StaffStudentsBoardPanelProps => ({
  isStudentsView: true,
  loadingStatus: {
    paymentsLoading: false,
    onRefreshPaymentsBoard: vi.fn(),
  },
  clerkSync: {
    canManageClerkSync: false,
    clerkSyncLoading: false,
    clerkSyncRepairing: false,
    clerkSyncError: null,
    clerkSyncMessage: null,
    clerkSyncHealth: null,
    onCheckClerkSync: vi.fn(),
    onRepairClerkSync: vi.fn(),
    clerkMismatchByUserId: new Map(),
    clerkSyncUserBusyId: null,
    onSyncClerkUser: vi.fn(),
  },
  terminalAlerts: {
    prioritizedTerminalPinAlerts: [],
    hasAnyTerminalPinAlerts: false,
    nowTs: Date.parse("2026-05-26T12:00:00.000Z"),
  },
  controls: createControls(),
  cards: {
    displayedStudentCards: [],
    filteredStudentCardsCount: 0,
    searchResultCards: null,
    shouldPreservePaymentBoard: false,
    cardContext: "daily",
    cardVariant: {
      context: "daily",
      showCheckout: true,
      showCashBulkSelection: true,
      showPinActions: true,
      showMailCopyActions: true,
      showHistorySubtitle: false,
      showHistoryTooltip: false,
      showLatestClassAttended: true,
      showActivePackage: true,
      showCheckInStatus: true,
    },
    studentSearchQuery: "",
    historyFrom: "",
    historyTo: "",
    selectedPaymentIds: [],
    selectPaymentIds: vi.fn(),
    deselectPaymentIds: vi.fn(),
    onSettlementBulkUpdate: vi.fn(),
    paymentHistoryStudentId: null,
    attendanceHistoryStudentId: null,
    setPaymentHistoryAnchor: vi.fn(),
    setAttendanceHistoryAnchor: vi.fn(),
    setPaymentHistoryStudentId: vi.fn(),
    setAttendanceHistoryStudentId: vi.fn(),
    setAuditHistoryAnchor: vi.fn(),
    setAuditHistoryStudentId: vi.fn(),
    setAuditHistoryStudentName: vi.fn(),
    usersWithAuditEntries: new Set<string>(),
    canOperateStudentPins: false,
    openStudentPinModal: vi.fn(),
    openStudentPinModalForProfile: vi.fn(),
    openOverrideModal: vi.fn(),
    currentRole: "staff",
    currentCategory: null,
    formatMoney: (cents) => `$${(cents / 100).toFixed(2)}`,
  },
  pagination: {
    currentPage: 1,
    totalPages: 1,
    setCurrentPage: vi.fn(),
  },
  ...overrides,
})

// ---------------------------------------------------------------------------
// Render harness
// ---------------------------------------------------------------------------

describe("StaffStudentsBoardPanel", () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
    }
    container?.remove()
    root = null
    container = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderPanel(props: StaffStudentsBoardPanelProps) {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(<StaffStudentsBoardPanel {...props} />)
    })
    return container
  }

  it("keeps staff presence degradation separate from Clerk sync props", () => {
    const props = buildStaffStudentsBoardPanelProps(
      createBuildInput({
        clerkSyncError: null,
        directoryStatusMessage: "Staff user presence is temporarily unavailable. Showing saved user rows.",
      }),
    )

    expect("staffUserPresenceMessage" in props).toBe(false)
    expect(props.clerkSync.clerkSyncError).toBeNull()
  })

  it("returns null when isStudentsView is false", async () => {
    const node = await renderPanel(createProps({ isStudentsView: false }))
    expect(node.textContent).not.toContain("Student payment board")
    expect(node.querySelector("#students-payments")).toBeNull()
  })

  it("renders header and triggers refresh callback on click", async () => {
    const onRefreshPaymentsBoard = vi.fn()
    const node = await renderPanel(
      createProps({
        loadingStatus: { paymentsLoading: false, onRefreshPaymentsBoard },
      }),
    )

    expect(node.textContent).toContain("Student payment board")

    const refreshButton = node.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh payments board"]',
    )
    expect(refreshButton).not.toBeNull()
    await act(async () => {
      refreshButton!.click()
    })
    expect(onRefreshPaymentsBoard).toHaveBeenCalledTimes(1)
  })

  it("renders Clerk sync banner when users need sync and Sync users wires repair", async () => {
    const onRepairClerkSync = vi.fn()
    const node = await renderPanel(
      createProps({
        clerkSync: {
          canManageClerkSync: true,
          clerkSyncLoading: false,
          clerkSyncRepairing: false,
          clerkSyncError: null,
          clerkSyncMessage: null,
          clerkSyncHealth: {
            clerkUsers: 5,
            dbUsersWithClerkId: 4,
            missingCount: 2,
            missingUsers: [
              { clerkId: "c-1", email: "user1@example.com" },
              { clerkId: "c-2", email: "user2@example.com" },
            ],
          },
          onCheckClerkSync: vi.fn(),
          onRepairClerkSync,
          clerkMismatchByUserId: new Map(),
          clerkSyncUserBusyId: null,
          onSyncClerkUser: vi.fn(),
        },
      }),
    )

    expect(node.textContent).toContain("Users need sync")

    const syncButton = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Sync users",
    )
    expect(syncButton).toBeDefined()

    await act(async () => {
      syncButton!.click()
    })
    expect(onRepairClerkSync).toHaveBeenCalledTimes(1)
  })

  it("shows neutral Clerk sync unavailable status when only the health check errors", async () => {
    const node = await renderPanel(
      createProps({
        clerkSync: {
          canManageClerkSync: true,
          clerkSyncLoading: false,
          clerkSyncRepairing: false,
          clerkSyncError: "Service temporarily busy. Please try again shortly.",
          clerkSyncMessage: null,
          clerkSyncHealth: null,
          onCheckClerkSync: vi.fn(),
          onRepairClerkSync: vi.fn(),
          clerkMismatchByUserId: new Map(),
          clerkSyncUserBusyId: null,
          onSyncClerkUser: vi.fn(),
        },
      }),
    )

    expect(node.textContent).toContain("User sync unavailable")
    expect(node.textContent).toContain("User sync status is temporarily unavailable")
    expect(node.textContent).not.toContain("Users need sync")
    expect(node.textContent).toContain("Check users")
    expect(node.textContent).toContain("Sync users")
  })

  it("hides staff presence degradation on the empty Student payment board", async () => {
    const node = await renderPanel(
      buildStaffStudentsBoardPanelProps(
        createBuildInput({
          directoryStatusMessage: "Staff user presence is temporarily unavailable. Showing saved user rows.",
        }),
      ),
    )

    expect(node.textContent).toContain("No student payments found.")
    expect(node.textContent).not.toContain("Staff user presence is temporarily unavailable. Showing saved user rows.")
    expect(node.textContent).not.toContain("User sync unavailable")
    expect(node.textContent).not.toContain("Check users")
    expect(node.textContent).not.toContain("Sync users")
  })

  it("hides Clerk sync banner when user cannot manage and nothing is wrong", async () => {
    const node = await renderPanel(createProps())
    expect(node.textContent).not.toContain("Users need sync")
    expect(node.textContent).not.toContain("Sync users")
  })

  it("renders terminal PIN alerts strip only when alerts exist", async () => {
    const empty = await renderPanel(createProps())
    expect(empty.textContent).not.toContain("Terminal alerts")

    const node = await renderPanel(
      createProps({
        terminalAlerts: {
          prioritizedTerminalPinAlerts: [sampleAlert],
          hasAnyTerminalPinAlerts: true,
          nowTs: Date.parse("2026-05-26T12:00:00.000Z"),
        },
      }),
    )

    expect(node.textContent).toContain("Terminal alerts")
    expect(node.textContent).toContain("Front Desk")
    expect(node.textContent).toContain("Multiple PIN misses detected.")
    expect(node.textContent).toContain("Auto-refresh every 5s")
  })

  it("wires pagination Previous/Next buttons and respects boundaries", async () => {
    const setCurrentPage = vi.fn()
    const node = await renderPanel(
      createProps({
        pagination: { currentPage: 1, totalPages: 3, setCurrentPage },
      }),
    )

    expect(node.textContent).toContain("Page 1 / 3")

    const buttons = Array.from(node.querySelectorAll("button"))
    const previousBtn = buttons.find((btn) => btn.textContent === "Previous")
    const nextBtn = buttons.find((btn) => btn.textContent === "Next")

    expect(previousBtn).toBeDefined()
    expect(nextBtn).toBeDefined()
    expect(previousBtn!.disabled).toBe(true)
    expect(nextBtn!.disabled).toBe(false)

    await act(async () => {
      nextBtn!.click()
    })
    expect(setCurrentPage).toHaveBeenCalledTimes(1)

    // Boundary: at last page Next is disabled.
    const lastPageNode = await renderPanel(
      createProps({
        pagination: { currentPage: 3, totalPages: 3, setCurrentPage: vi.fn() },
      }),
    )
    const lastButtons = Array.from(lastPageNode.querySelectorAll("button"))
    const lastNextBtn = lastButtons.find((btn) => btn.textContent === "Next")
    expect(lastNextBtn!.disabled).toBe(true)
  })

  it("hides pagination footer when there is only one page", async () => {
    const node = await renderPanel(
      createProps({
        pagination: { currentPage: 1, totalPages: 1, setCurrentPage: vi.fn() },
      }),
    )
    expect(node.textContent).not.toContain("Page 1 / 1")
    expect(node.textContent).not.toContain("Previous")
  })

  it("offers the school cash receipt only in the authorized Students view", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-10T20:45:00Z"))
    const props = createProps({
      cards: {
        ...createProps().cards,
        currentCategory: "front_desk",
        displayedStudentCards: [createProfileCard()],
        filteredStudentCardsCount: 1,
      },
    })
    const node = await renderPanel(props)
    const action = 'button[aria-label="Record $30 cash for Test Student"]'
    expect(node.querySelector(action)).not.toBeNull()
    expect(node.querySelector('button[aria-label="Fast Pay for Test Student"]')).not.toBeNull()

    await act(async () => {
      root!.render(<StaffStudentsBoardPanel {...props} isStudentsView={false} />)
    })
    expect(node.querySelector(action)).toBeNull()
  })

  it("shows Fast Pay and no PIN control for profile cards without package credit", async () => {
    const node = await renderPanel(
      createProps({
        cards: {
          ...createProps().cards,
          displayedStudentCards: [createProfileCard({ pinStatus: "provisional" })],
          filteredStudentCardsCount: 1,
          canOperateStudentPins: true,
        },
      }),
    )

    expect(node.textContent).toContain("Fast Pay")
    // PINs are no longer used: no Prov/Reissue PIN control anywhere on the card.
    expect(node.textContent).not.toContain("Prov PIN")
    expect(node.textContent).not.toContain("Reissue PIN")
    expect(node.textContent).not.toContain("Provisional PIN")
  })

  it("shows Fast Sign for profile cards with usable package credit", async () => {
    const node = await renderPanel(
      createProps({
        cards: {
          ...createProps().cards,
          displayedStudentCards: [
            createProfileCard({
              activePackage: {
                label: "10 classes",
                totalCredits: 10,
                remainingCredits: 3,
                isUnlimited: false,
                expiresAt: null,
              },
              remainingCredits: 3,
            }),
          ],
          filteredStudentCardsCount: 1,
        },
      }),
    )

    expect(node.textContent).toContain("Fast Sign")
    expect(node.textContent).not.toContain("Fast Pay")
  })

  it("shows the adaptive fast action on payment-backed cards", async () => {
    const payment = createPaymentRow({
      purchaseSource: "kiosk",
      activePackage: {
        id: "pkg-1",
        label: "Unlimited",
        totalCredits: null,
        remainingCredits: null,
        isUnlimited: true,
        expiresAt: null,
        status: "active",
      },
      studentPin: {
        ...createPaymentRow().studentPin,
        provisionalActive: true,
      },
    })
    const node = await renderPanel(
      createProps({
        cards: {
          ...createProps().cards,
          displayedStudentCards: [{
            source: "payment",
            key: "user-1",
            allPayments: [payment],
            latestPayment: payment,
            latestAttendedPayment: null,
            totalPayments: 1,
            totalCollectedCents: 0,
            paidPayments: 0,
            checkedInPayments: 0,
            coursesPurchasedCount: 1,
            totalPackageClassesConsumed: 0,
            completedClassesTotal: 0,
            packageClassesUsedTotal: 0,
          }],
          filteredStudentCardsCount: 1,
          canOperateStudentPins: true,
        },
      }),
    )

    expect(node.textContent).toContain("Fast Sign")
    // PINs are no longer used: neither the badge nor the action button shows PIN copy.
    expect(node.textContent).not.toContain("Prov PIN")
    expect(node.textContent).not.toContain("Reissue PIN")
    expect(node.textContent).toContain("Kiosk / Terminal")
  })

  it("groups front desk students with terminal payments instead of web", async () => {
    const payment = createPaymentRow({ purchaseSource: "front_desk" })
    const node = await renderPanel(
      createProps({
        cards: {
          ...createProps().cards,
          displayedStudentCards: [{
            source: "payment",
            key: "user-1",
            allPayments: [payment],
            latestPayment: payment,
            latestAttendedPayment: null,
            totalPayments: 1,
            totalCollectedCents: 2000,
            paidPayments: 0,
            checkedInPayments: 0,
            coursesPurchasedCount: 1,
            totalPackageClassesConsumed: 0,
            completedClassesTotal: 0,
            packageClassesUsedTotal: 0,
          }],
          filteredStudentCardsCount: 1,
        },
      }),
    )

    expect(node.textContent).toContain("Kiosk / Terminal / Front desk")
    expect(node.textContent).not.toContain("Web")
  })

  it("previews promo before processing and processes both classes after accept", async () => {
    const onRefreshPaymentsBoard = vi.fn()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          mode: "fast_pay",
          promoOffer: {
            linkedCourseSlug: "bjj-advanced",
            linkedCourseTitle: "BJJ Advanced",
            linkedFromCourseSlug: "bjj-fundamentals",
            priceCents: 1000,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ mode: "promo_cash" }),
      })
    vi.stubGlobal("fetch", fetchMock)

    const node = await renderPanel(
      createProps({
        loadingStatus: { paymentsLoading: false, onRefreshPaymentsBoard },
        cards: {
          ...createProps().cards,
          displayedStudentCards: [createProfileCard()],
          filteredStudentCardsCount: 1,
        },
      }),
    )

    const fastPayButton = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Fast Pay",
    )
    expect(fastPayButton).toBeDefined()

    await act(async () => {
      fastPayButton!.click()
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/staff/students/fast-class-action",
      expect.objectContaining({ body: JSON.stringify({ userId: "user-1", previewOnly: true }) }),
    )
    expect(onRefreshPaymentsBoard).not.toHaveBeenCalled()
    expect(node.textContent).toContain("Staying for the next class?")
    expect(node.textContent).toContain("BJJ Advanced")
    expect(node.querySelector('[role="dialog"]')).not.toBeNull()

    const acceptButton = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Yes, add promo",
    )
    expect(acceptButton).toBeDefined()

    await act(async () => {
      acceptButton!.click()
    })

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/staff/students/fast-class-action",
      expect.objectContaining({
        body: JSON.stringify({
          userId: "user-1",
          includeConsecutive: true,
        }),
      }),
    )
    expect(onRefreshPaymentsBoard).toHaveBeenCalledTimes(1)
  })

  it("shows a blocking popup when fast action returns a pending payment error", async () => {
    const onRefreshPaymentsBoard = vi.fn()
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        code: "pending_payment",
        error: "You still have a pending payment. Please resolve it first.",
      }),
    })
    vi.stubGlobal("fetch", fetchMock)

    const node = await renderPanel(
      createProps({
        loadingStatus: { paymentsLoading: false, onRefreshPaymentsBoard },
        cards: {
          ...createProps().cards,
          displayedStudentCards: [createProfileCard()],
          filteredStudentCardsCount: 1,
        },
      }),
    )

    const fastPayButton = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Fast Pay",
    )
    expect(fastPayButton).toBeDefined()

    await act(async () => {
      fastPayButton!.click()
    })

    expect(node.querySelector('[role="dialog"]')).not.toBeNull()
    expect(node.textContent).toContain("Action blocked")
    expect(node.textContent).toContain("You still have a pending payment. Please resolve it first.")
    expect(onRefreshPaymentsBoard).not.toHaveBeenCalled()
  })

  describe("Edit info button visibility", () => {
    const minimalProfileCard: StudentProfileCard = {
      source: "profile",
      key: "student-1",
      userId: "user-1",
      displayName: "Test Student",
      email: "student@example.com",
      phone: null,
      avatarUrl: null,
      registeredAt: "2024-01-01T00:00:00.000Z",
      checkInStatus: "none",
      latestClassAttended: null,
      latestCheckInAt: null,
      lastPayment: null,
      lastCourse: null,
      paymentStatus: null,
      activePackage: null,
      remainingCredits: null,
      outstandingBalance: null,
      pinStatus: "none",
      cashSettlement: null,
      pendingSettlement: null,
      pointsBalance: 0,
    }

    it("shows Edit info for staff with front_desk category", async () => {
      const node = await renderPanel(
        createProps({
          cards: {
            ...createProps().cards,
            displayedStudentCards: [minimalProfileCard],
            filteredStudentCardsCount: 1,
            currentRole: "staff",
            currentCategory: "front_desk",
          },
        }),
      )
      const buttons = Array.from(node.querySelectorAll("button"))
      const editInfoButton = buttons.find((btn) => btn.textContent?.trim() === "Edit info")
      expect(editInfoButton).toBeDefined()
    })

    it("hides Edit info for staff without front_desk category", async () => {
      const node = await renderPanel(
        createProps({
          cards: {
            ...createProps().cards,
            displayedStudentCards: [minimalProfileCard],
            filteredStudentCardsCount: 1,
            currentRole: "staff",
            currentCategory: "teacher",
          },
        }),
      )
      const buttons = Array.from(node.querySelectorAll("button"))
      const editInfoButton = buttons.find((btn) => btn.textContent?.trim() === "Edit info")
      expect(editInfoButton).toBeUndefined()
    })

    it("shows Edit info for owner", async () => {
      const node = await renderPanel(
        createProps({
          cards: {
            ...createProps().cards,
            displayedStudentCards: [minimalProfileCard],
            filteredStudentCardsCount: 1,
            currentRole: "owner",
            currentCategory: "partner",
          },
        }),
      )
      const buttons = Array.from(node.querySelectorAll("button"))
      const editInfoButton = buttons.find((btn) => btn.textContent?.trim() === "Edit info")
      expect(editInfoButton).toBeDefined()
    })

    it("shows Edit info for admin", async () => {
      const node = await renderPanel(
        createProps({
          cards: {
            ...createProps().cards,
            displayedStudentCards: [minimalProfileCard],
            filteredStudentCardsCount: 1,
            currentRole: "admin",
            currentCategory: "manager",
          },
        }),
      )
      const buttons = Array.from(node.querySelectorAll("button"))
      const editInfoButton = buttons.find((btn) => btn.textContent?.trim() === "Edit info")
      expect(editInfoButton).toBeDefined()
    })
  })

  it("passes refresh trigger through StaffPaymentsBoardControls payment category change", async () => {
    const onPaymentCategoryChange = vi.fn()
    const controls = createControls()
    const node = await renderPanel(
      createProps({
        controls: { ...controls, onPaymentCategoryChange },
      }),
    )

    // StaffPaymentsBoardControls renders a "Card" filter button — clicking it should call our handler.
    const cardFilterButton = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Card",
    )
    expect(cardFilterButton).toBeDefined()
    await act(async () => {
      cardFilterButton!.click()
    })
    expect(onPaymentCategoryChange).toHaveBeenCalledWith("card")
  })

  it("keeps history mode when package and drop-in history stats apply their payment filters", async () => {
    const onPaymentCategoryChange = vi.fn()
    const setHistoryPaymentMethodFilter = vi.fn()
    const controls = createControls()
    const node = await renderPanel(createProps({
      controls: {
        ...controls,
        isHistoryMode: true,
        paymentCategoryFilter: "history",
        historyFrom: "2026-05-01",
        historyTo: "2026-05-26",
        historyReadableRange: "Thu 01 May 26 → Mon 26 May 26",
        historyDerivedStats: { ...controls.historyDerivedStats, packages: 2, dropIn: 3 },
        onPaymentCategoryChange,
        setHistoryPaymentMethodFilter,
      },
    }))

    const buttons = Array.from(node.querySelectorAll("button"))
    const packageStat = buttons.find((button) => button.textContent?.includes("2Packages"))
    const dropInStat = buttons.find((button) => button.textContent?.includes("3Drop-in"))

    expect(packageStat).toBeDefined()
    expect(dropInStat).toBeDefined()
    await act(async () => {
      packageStat!.click()
      dropInStat!.click()
    })

    expect(setHistoryPaymentMethodFilter).toHaveBeenNthCalledWith(1, "package")
    expect(setHistoryPaymentMethodFilter).toHaveBeenNthCalledWith(2, "dropin")
    expect(onPaymentCategoryChange).not.toHaveBeenCalled()
  })

  it("lets history mode select dates after today to review upcoming bookings", async () => {
    const onHistoryRangeChange = vi.fn()
    const controls = createControls()
    const node = await renderPanel(createProps({
      controls: {
        ...controls,
        isHistoryMode: true,
        paymentCategoryFilter: "history",
        todayDateIso: "2026-05-26",
        historyFrom: "2026-05-26",
        historyTo: "2026-05-26",
        onHistoryRangeChange,
      },
    }))

    const futureDay = Array.from(node.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "28"
    )

    expect(futureDay).toBeDefined()
    expect(futureDay!.disabled).toBe(false)
    expect(node.textContent).not.toContain("History mode only supports today or past dates.")
  })

  it("shows a yellow Verify pill with count and amount next to Pending", async () => {
    const controls = createControls()
    const node = await renderPanel(createProps({
      controls: { ...controls, studentsSummary: { ...controls.studentsSummary, pendingByContext: 3, verifyCount: 2, verifyAmountCents: 4500 } },
    }))

    const pills = Array.from(node.querySelectorAll("[data-summary-pill]"))
    const keys = pills.map((pill) => pill.getAttribute("data-summary-pill"))
    expect(keys.indexOf("verify")).toBe(keys.indexOf("pending") + 1)
    const verifyPill = pills.find((pill) => pill.getAttribute("data-summary-pill") === "verify")!
    expect(verifyPill.textContent).toContain("2")
    expect(verifyPill.textContent).toContain("$45.00")
    expect(verifyPill.textContent).toContain("Verify")
    expect(verifyPill.className).toContain("yellow")
  })

  it("offers a Verify option in the Status filter", async () => {
    const setPaymentsFilter = vi.fn()
    const controls = createControls()
    const node = await renderPanel(createProps({ controls: { ...controls, setPaymentsFilter } }))
    const select = Array.from(node.querySelectorAll("select")).find((element) =>
      Array.from(element.options).some((option) => option.value === "verify"))
    expect(select).toBeDefined()
    await act(async () => {
      select!.value = "verify"
      select!.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(setPaymentsFilter).toHaveBeenCalledWith("verify")
  })

  const paymentCard = (payment: PaymentRow) => ({
    source: "payment" as const,
    key: "user-1",
    allPayments: [payment],
    latestPayment: payment,
    latestAttendedPayment: null,
    totalPayments: 1,
    totalCollectedCents: 0,
    paidPayments: 0,
    checkedInPayments: 0,
    coursesPurchasedCount: 1,
    totalPackageClassesConsumed: 0,
    completedClassesTotal: 0,
    packageClassesUsedTotal: 0,
  })
  const renderDailyCard = (payment: PaymentRow) =>
    renderPanel(createProps({ cards: { ...createProps().cards, displayedStudentCards: [paymentCard(payment)], filteredStudentCardsCount: 1 } }))

  it("shows Verify in yellow with the amount on the daily student card within 24 h of the failed attempt, and not after", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-05-26T12:00:00.000Z"))
    const declined = createPaymentRow({
      paymentChannel: "card", paymentStatus: "failed", amount: 2500, verify: true, verifyReason: "card_declined",
      verifySince: "2026-05-26T02:00:00.000Z",
    })

    const recent = await renderDailyCard(declined)
    const verifyLine = recent.querySelector("[data-verify-balance]")
    expect(verifyLine?.textContent).toContain("Verify")
    expect(verifyLine?.textContent).toContain("$25.00")
    expect(verifyLine?.className).toContain("yellow")
    await act(async () => root?.unmount())
    container?.remove()
    root = null

    const stale = await renderDailyCard({ ...declined, verifySince: "2026-05-25T11:00:00.000Z" })
    expect(stale.querySelector("[data-verify-balance]")).toBeNull()
  })

  it("shows Collected/Dismiss actions on the student card only for verify rows", async () => {
    const paid = createPaymentRow({ id: "paid-1", paymentChannel: "card", paymentStatus: "paid", classPaid: true })
    const cashPending = createPaymentRow({ id: "cash-1", paymentChannel: "cash", paymentStatus: "pending", settlementStatus: "pending", classPaid: false })
    const declined = createPaymentRow({
      id: "card-1", paymentChannel: "card", paymentStatus: "failed", classPaid: false, amount: 2500,
      verify: true, verifyReason: "card_declined", verifySince: "2026-05-26T10:00:00.000Z",
    })
    const node = await renderPanel(createProps({
      cards: {
        ...createProps().cards,
        displayedStudentCards: [{ ...paymentCard(paid), allPayments: [paid, cashPending, declined], totalPayments: 3 }],
        filteredStudentCardsCount: 1,
      },
    }))
    const actionRows = Array.from(node.querySelectorAll("[data-verify-item]")).map((element) => element.getAttribute("data-verify-item"))
    expect(actionRows).toEqual(["card-1"])
  })

  it("keeps the outstanding balance in red and excludes the verify amount from it", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-05-26T12:00:00.000Z"))
    const cashPending = createPaymentRow({
      id: "cash-1", paymentChannel: "cash", paymentStatus: "pending", settlementStatus: "pending", classPaid: false,
      amount: 3100, outstandingBalance: 3100,
    })
    const declined = createPaymentRow({
      id: "card-1", paymentChannel: "card", paymentStatus: "failed", amount: 2500, outstandingBalance: 3100,
      verify: true, verifyReason: "card_declined", verifySince: "2026-05-26T10:00:00.000Z",
    })
    const node = await renderPanel(createProps({
      cards: {
        ...createProps().cards,
        displayedStudentCards: [{ ...paymentCard(cashPending), allPayments: [cashPending, declined], totalPayments: 2 }],
        filteredStudentCardsCount: 1,
      },
    }))
    const debtLine = Array.from(node.querySelectorAll("p")).find((element) => element.textContent?.includes("Outstanding balance"))
    expect(debtLine?.className).toContain("brand")
    expect(debtLine?.textContent).toContain("$31.00")
    expect(debtLine?.textContent).not.toContain("$56.00")
    const verifyLine = node.querySelector("[data-verify-balance]")
    expect(verifyLine?.textContent).toContain("$25.00")
    expect(verifyLine?.className).toContain("yellow")
    expect(verifyLine?.className).not.toContain("brand")
  })
})
