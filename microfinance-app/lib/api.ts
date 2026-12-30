// API utility functions for client components
import { invalidateDashboardCache } from './dashboardCache';
import { clearAllCaches } from './query/invalidate';
import { withReason } from './query/reason';

// Base URL for API requests
// Use relative URL to avoid CORS issues
const API_BASE_URL = '/api';

// Generic fetch function with error handling
async function fetchAPI<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`;

  try {
      // console.log(`Fetching from: ${url} with method: ${options.method || 'GET'}`);

    // Get active partner from localStorage if available
    let activePartner = 'Me';
    if (typeof window !== 'undefined') {
      const savedPartnerId = localStorage.getItem('selectedPartnerId');
      const savedPartnerName = localStorage.getItem('selectedPartnerName');
      if (savedPartnerId && savedPartnerName) {
        activePartner = savedPartnerName;
      }
    }

    // Create fetch options with defaults that work well in Next.js
    const fetchOptions: RequestInit = {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-active-partner': activePartner,
        ...options.headers,
      },
      // Ensure credentials are included
      credentials: 'include',
      // Disable cache for API requests
      cache: 'no-store',
    };

    // console.log('Fetch options:', JSON.stringify(fetchOptions, null, 2));

    // Add timeout to fetch request
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        signal: controller.signal
      });

      clearTimeout(timeoutId); // Clear the timeout if fetch completes

      // console.log(`Response status: ${response.status} ${response.statusText}`);

      if (!response.ok) {
        let errorMessage = 'An error occurred while fetching data';
        try {
          const errorData = await response.json();
          errorMessage = errorData.error || errorMessage;
        } catch (e) {
          // If response.json() fails, use status text
          errorMessage = `${response.status}: ${response.statusText || errorMessage}`;
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      // A successful write can change the dashboard totals.
      if (options.method && options.method.toUpperCase() !== 'GET') {
        invalidateDashboardCache();
      }
      return data;
    } catch (fetchError: any) {
      if (fetchError.name === 'AbortError') {
        throw new Error('Request timed out. The server took too long to respond.');
      }
      throw fetchError;
    }
  } catch (error: any) {
    // console.error(`Error fetching ${url}:`, error);

    // Add more detailed error information
    if (error instanceof TypeError && error.message === 'Failed to fetch') {
      // console.error('Network error: This could be due to CORS, network connectivity, or server unavailability');
      throw new Error('Network error: Unable to connect to the server. Please check your internet connection and try again.');
    }

    throw error;
  } finally {
    // console.log(`Fetch operation completed for ${url}`);
  }
}

// Chit Fund Template API functions (consolidated)
export const chitFundTemplateAPI = {
  getAll: (includeArchived = false) => {
    let url = '/chit-fund-templates/consolidated?action=list';
    if (includeArchived) url += '&includeArchived=true';
    return fetchAPI<any>(url);
  },

  getById: (id: number) => fetchAPI<any>(`/chit-fund-templates/consolidated?action=detail&id=${id}`),

  create: (data: any) => fetchAPI<any>('/chit-fund-templates/consolidated?action=create', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  update: (id: number, data: any) => fetchAPI<any>(`/chit-fund-templates/consolidated?action=update&id=${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  }),

  // Soft-archive by default; pass { hard: true } to attempt a permanent delete (409 if in use).
  delete: (id: number, opts: { hard?: boolean } = {}) =>
    fetchAPI<any>(`/chit-fund-templates/consolidated?action=delete&id=${id}${opts.hard ? '&hard=true' : ''}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    }),
};

// Chit Fund API functions (consolidated)
export const chitFundAPI = {
  getAll: (page = 1, pageSize = 10, status?: string) => {
    let url = `/chit-funds/consolidated?action=list&page=${page}&pageSize=${pageSize}`;
    if (status) url += `&status=${status}`;
    return fetchAPI<any>(url);
  },

  getById: (id: number) => fetchAPI<any>(`/chit-funds/consolidated?action=detail&id=${id}`),

  create: (data: any) => fetchAPI<any>('/chit-funds/consolidated?action=create', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  update: (id: number, data: any) => fetchAPI<any>(`/chit-funds/consolidated?action=update&id=${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  }),

  delete: (id: number, reason: string) => fetchAPI<any>(`/chit-funds/consolidated?action=delete&id=${id}${withReason(reason)}`, {
    method: 'DELETE',
    body: JSON.stringify({}),
  }),

  getMembers: (id: number, page = 1, pageSize = 10) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=members&id=${id}&page=${page}&pageSize=${pageSize}`),

  getMemberDetail: (id: number, memberId: number) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=member-detail&id=${id}&memberId=${memberId}`),

  addMember: (id: number, data: any) => fetchAPI<any>(`/chit-funds/consolidated?action=add-member&id=${id}`, {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  updateMember: (id: number, memberId: number, data: any) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=update-member&id=${id}&memberId=${memberId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  deleteMember: (id: number, memberId: number, reason: string) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=delete-member&id=${id}&memberId=${memberId}${withReason(reason)}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    }),

  getContributions: (id: number, memberId?: number, page = 1, pageSize = 10) => {
    let url = `/chit-funds/consolidated?action=contributions&id=${id}&page=${page}&pageSize=${pageSize}`;
    if (memberId) url += `&memberId=${memberId}`;
    return fetchAPI<any>(url);
  },

  addContribution: (id: number, data: any) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=add-contribution&id=${id}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  /** `reason` (5+ characters) is required when the amount or paid date changes (kept in the audit log). */
  updateContribution: (id: number, contributionId: number, data: any, reason?: string) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=update-contribution&id=${id}${reason ? withReason(reason) : ''}`, {
      method: 'PUT',
      body: JSON.stringify({ contributionId, ...data }),
    }),

  deleteContribution: (id: number, contributionId: number, reason: string) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=delete-contribution&id=${id}${withReason(reason)}`, {
      method: 'DELETE',
      body: JSON.stringify({ contributionId }),
    }),

  getAuctions: (id: number, page = 1, pageSize = 10) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=auctions&id=${id}&page=${page}&pageSize=${pageSize}`),

  addAuction: (id: number, data: any) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=add-auction&id=${id}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  /** `reason` (5+ characters) is required when the amount or date changes (kept in the audit log). */
  updateAuction: (id: number, auctionId: number, data: any, reason?: string) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=update-auction&id=${id}${reason ? withReason(reason) : ''}`, {
      method: 'PUT',
      body: JSON.stringify({ auctionId, ...data }),
    }),

  deleteAuction: (id: number, auctionId: number, reason: string) =>
    fetchAPI<any>(`/chit-funds/consolidated?action=delete-auction&id=${id}${withReason(reason)}`, {
      method: 'DELETE',
      body: JSON.stringify({ auctionId }),
    }),

  exportChitFund: (id: number) => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/chit-funds/consolidated?action=export&id=${id}`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },
};

// Loan API functions (consolidated)
export const loanAPI = {
  getAll: (page = 1, pageSize = 10, status?: string) => {
    let url = `/loans/consolidated?action=list&page=${page}&pageSize=${pageSize}`;
    if (status) url += `&status=${status}`;
    return fetchAPI<any>(url);
  },

  getById: (id: number) => fetchAPI<any>(`/loans/consolidated?action=detail&id=${id}`),

  create: (data: any) => fetchAPI<any>('/loans/consolidated?action=create', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  update: (id: number, data: any) => fetchAPI<any>(`/loans/consolidated?action=update&id=${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  }),

  delete: (id: number, reason: string) => fetchAPI<any>(`/loans/consolidated?action=delete&id=${id}${withReason(reason)}`, {
    method: 'DELETE',
    body: JSON.stringify({}),
  }),

  getRepayments: (id: number, page = 1, pageSize = 10) =>
    fetchAPI<any>(`/loans/consolidated?action=repayments&id=${id}&page=${page}&pageSize=${pageSize}`),

  addRepayment: (id: number, data: any) => fetchAPI<any>(`/loans/consolidated?action=add-repayment&id=${id}`, {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  deleteRepayment: (id: number, repaymentId: number, reason: string) => fetchAPI<any>(`/loans/consolidated?action=delete-repayment&id=${id}${withReason(reason)}`, {
    method: 'DELETE',
    body: JSON.stringify({ repaymentId }),
  }),

  deleteRepayments: (id: number, repaymentIds: number[], reason: string) => fetchAPI<any>(`/loans/consolidated?action=delete-repayment&id=${id}${withReason(reason)}`, {
    method: 'DELETE',
    body: JSON.stringify({ repaymentIds }),
  }),

  getPaymentSchedules: (id: number, includeAll = false) => fetchAPI<any>(`/loans/consolidated?action=payment-schedules&id=${id}&includeAll=${includeAll}`),

  recordPayment: (id: number, data: any) => loanAPI.addRepayment(id, data),

  updateOverdueAmount: (id: number) => fetchAPI<any>(`/loans/consolidated?action=update-overdue&id=${id}`, {
    method: 'POST',
    body: JSON.stringify({}),
  }),

  updateAllOverdueAmounts: () => fetchAPI<any>('/loans/consolidated?action=update-overdue', {
    method: 'POST',
    body: JSON.stringify({}),
  }),

  exportLoan: (id: number) => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/loans/consolidated?action=export&id=${id}`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },

  exportAllLoans: () => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/loans/consolidated?action=export-all`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },

  exportSelectedLoans: (loanIds: number[]) => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/loans/consolidated?action=export-selected&ids=${loanIds.join(',')}`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },
};

// User API functions (consolidated)
export const authAPI = {
  // Both drop every cached query so one user never sees another user's data.
  login: (email: string, password: string) => fetchAPI<any>('/user?action=login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  }).then((result) => {
    clearAllCaches();
    return result;
  }),

  /** The code after the password, when login answered `twoStepRequired`. */
  twoStepLogin: (code: string, remember: boolean) => fetchAPI<any>('/user?action=two-step-login', {
    method: 'POST',
    body: JSON.stringify({ code, remember }),
  }).then((result) => {
    clearAllCaches();
    return result;
  }),

  logout: () => fetchAPI<any>('/user?action=logout', {
    method: 'POST',
  }).then((result) => {
    clearAllCaches();
    return result;
  }),

  getCurrentUser: () => fetchAPI<any>('/user?action=me'),


  changePassword: (data: { currentPassword: string; newPassword: string }) => fetchAPI<any>('/user?action=change-password', {
    method: 'POST',
    body: JSON.stringify(data),
  }),
};

// Define the financial data point type
export interface FinancialDataPoint {
  period: string;
  cashInflow: number;
  cashOutflow: number;
  profit: number;
  loanProfit: number;
  chitFundProfit: number;
  outsideAmount: number;
  outsideAmountBreakdown: {
    loanRemainingAmount: number;
    chitFundOutsideAmount: number;
  };
  cashFlowDetails: {
    contributionInflow: number;
    repaymentInflow: number;
    auctionOutflow: number;
    loanOutflow: number;
    netCashFlow: number;
  };
  profitDetails: {
    interestPayments: number;
    documentCharges: number;
    auctionCommissions: number;
  };
  transactionCounts: {
    loanDisbursements: number;
    loanRepayments: number;
    chitFundContributions: number;
    chitFundAuctions: number;
    totalTransactions: number;
  };
  periodRange: {
    startDate: string;
    endDate: string;
  };
}

// Define the financial data response type
export interface FinancialDataResponse {
  labels: string[];
  cashInflow: number[];
  cashOutflow: number[];
  profit: number[];
  outsideAmount: number[];
  periodsData?: FinancialDataPoint[];
}

// Dashboard API functions (consolidated)
export const dashboardAPI = {
  getSummary: () => fetchAPI<any>('/dashboard/consolidated?action=summary'),

  getActivities: () => fetchAPI<any[]>('/dashboard/consolidated?action=activities'),

  getUpcomingEvents: () => fetchAPI<any>('/dashboard/consolidated?action=events'),

  getFinancialData: (duration: string = 'monthly', limit: number = 12) =>
    fetchAPI<FinancialDataResponse>(`/dashboard/consolidated?action=financial-data&duration=${duration}&limit=${limit}`),

  exportFinancialData: (duration: string = 'monthly', limit: number = 12) => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/dashboard/consolidated?action=export&duration=${duration}&limit=${limit}`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },

  exportSinglePeriodData: (period: string, startDate: string, endDate: string) => {
    // This is a special case that needs to trigger a file download
    window.location.href = `/api/dashboard/consolidated?action=export&duration=single&period=${encodeURIComponent(period)}&startDate=${startDate}&endDate=${endDate}`;
    return Promise.resolve(); // Return a resolved promise for consistency
  },

  emailExport: (data: any) => fetchAPI<any>('/dashboard/consolidated?action=email-export', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  // Transaction email export
  emailTransactions: (data: any) => fetchAPI<any>('/transactions?action=email-export', {
    method: 'POST',
    body: JSON.stringify(data),
  }),
};

// Email API functions
export const emailAPI = {
  testConfiguration: () => fetchAPI<any>('/email?action=test-config', {
    method: 'POST',
  }),

  sendDashboardExport: (data: any) => fetchAPI<any>('/email?action=send-dashboard-export', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  sendCustomEmail: (data: any) => fetchAPI<any>('/email?action=send-custom', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  getStatus: () => fetchAPI<any>('/email'),
};

// Global Members API functions (consolidated)
export const memberAPI = {
  getAll: (page = 1, pageSize = 10, search = '') =>
    fetchAPI<any>(`/members/consolidated?action=list&page=${page}&pageSize=${pageSize}${search ? `&search=${encodeURIComponent(search)}` : ''}`),

  getDues: (id: number, horizonDays = 30) => fetchAPI<any>(`/members/consolidated?action=dues&id=${id}&horizonDays=${horizonDays}`),

  getPaymentHistory: (id: number, { page = 1, pageSize = 20, kind = '', account = '' } = {}) =>
    fetchAPI<any>(`/members/consolidated?action=history&id=${id}&page=${page}&pageSize=${pageSize}${kind ? `&kind=${kind}` : ''}${account ? `&account=${encodeURIComponent(account)}` : ''}`),

  getById: (id: number) => fetchAPI<any>(`/members/consolidated?action=detail&id=${id}`),

  create: (data: any) => fetchAPI<any>('/members/consolidated?action=create', {
    method: 'POST',
    body: JSON.stringify(data),
  }),

  update: (id: number, data: any) => fetchAPI<any>(`/members/consolidated?action=update&id=${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  }),

  delete: (id: number, reason: string) => fetchAPI<any>(`/members/consolidated?action=delete&id=${id}${withReason(reason)}`, {
    method: 'DELETE',
    body: JSON.stringify({}),
  }),
};

// Balance API functions
export const balanceAPI = {
  getSummary: () => fetchAPI<any>('/balance/summary'),
};

// Transaction API functions (consolidated)
export const transactionAPI = {
  getAll: (page = 1, pageSize = 10, type?: string, partner?: string) => {
    let url = `/transactions?page=${page}&pageSize=${pageSize}`;
    if (type) url += `&type=${type}`;
    if (partner) url += `&partner=${partner}`;
    return fetchAPI<any>(url);
  },

  create: (data: any) => fetchAPI<any>('/transactions', {
    method: 'POST',
    body: JSON.stringify(data),
  }),
};
