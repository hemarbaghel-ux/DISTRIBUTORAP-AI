import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, User } from 'firebase/auth';
import {
  AlertTriangle,
  Building2,
  Download,
  FileCheck2,
  FileStack,
  FileUp,
  GitCompareArrows,
  History,
  LogIn,
  LogOut,
  Plus,
} from 'lucide-react';
import { getFirebaseClientAuth } from './lib/firebase.ts';
import {
  ApExceptionRecord,
  AuditLogRecord,
  DashboardMetrics,
  DocumentRecord,
  ExceptionReviewStatus,
  ExportBatchRecord,
  ExtractionRecord,
  OrganizationRecord,
  ThreeWayMatchResult,
  UnitConversionRule,
  VendorVerificationRecord,
} from './types/ap.ts';
import {
  createInitialDemoAuditLogs,
  createInitialDemoDocuments,
  DEMO_ORGANIZATION,
} from './data/demoSeed.ts';
import { validateAndReconcileExtraction } from './lib/extractionValidator.ts';
import {
  runOrganizationThreeWayMatches,
  ThreeWayToleranceConfig,
} from './lib/threeWayMatch.ts';
import { DocumentQueueView } from './components/DocumentQueueView.tsx';
import { ReviewWorkbenchView } from './components/ReviewWorkbenchView.tsx';
import { ThreeWayMatchView } from './components/ThreeWayMatchView.tsx';
import { ExceptionDashboardView } from './components/ExceptionDashboardView.tsx';
import { AuditTrailView } from './components/AuditTrailView.tsx';
import { AccountingExportView } from './components/AccountingExportView.tsx';
import { IngestDocumentModal } from './components/IngestDocumentModal.tsx';

type NavTab = 'queue' | 'review' | 'matching' | 'exceptions' | 'audit' | 'export';

const INITIAL_DEMO_UOM_RULES: UnitConversionRule[] = [
  {
    id: 'uom-demo-1',
    organizationId: DEMO_ORGANIZATION.id,
    sku: null,
    fromUom: 'CS',
    toUom: 'EA',
    multiplier: '12',
  },
  {
    id: 'uom-demo-2',
    organizationId: DEMO_ORGANIZATION.id,
    sku: null,
    fromUom: 'BX',
    toUom: 'EA',
    multiplier: '50',
  },
];

function buildPreviewExceptions(
  docs: DocumentRecord[],
  uomRules: UnitConversionRule[],
  existingResolutions: Map<string, Partial<ApExceptionRecord>>,
): ApExceptionRecord[] {
  const matches = runOrganizationThreeWayMatches(docs, { unitConversions: uomRules });
  const now = new Date().toISOString();
  const out: ApExceptionRecord[] = [];
  for (const m of matches) {
    m.structuredExceptions.forEach((ex, idx) => {
      const id = `exc-${m.invoiceDocId}-${ex.category}-${idx}`;
      const saved = existingResolutions.get(id);
      out.push({
        id,
        organizationId: DEMO_ORGANIZATION.id,
        documentId: m.invoiceDocId,
        matchResultId: m.id ?? null,
        documentNumber: ex.documentNumber,
        supplierName: ex.supplierName,
        poReference: ex.poReference,
        category: ex.category,
        severity: ex.severity,
        amountAffected: ex.amountAffected,
        expectedValue: ex.expectedValue,
        actualValue: ex.actualValue,
        explanation: ex.explanation,
        evidence: ex.evidence,
        reviewStatus: saved?.reviewStatus ?? 'open',
        resolutionNotes: saved?.resolutionNotes ?? null,
        resolvedByEmail: saved?.resolvedByEmail ?? null,
        resolvedAt: saved?.resolvedAt ?? null,
        createdAt: now,
        updatedAt: saved?.updatedAt ?? now,
      });
    });
  }
  return out;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('queue');
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [organizations, setOrganizations] = useState<OrganizationRecord[]>([DEMO_ORGANIZATION]);
  const [activeOrgId, setActiveOrgId] = useState<string>(DEMO_ORGANIZATION.id);
  const [isCreatingOrg, setIsCreatingOrg] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');

  const [documents, setDocuments] = useState<DocumentRecord[]>(() => createInitialDemoDocuments());
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>(() => createInitialDemoAuditLogs());
  const [unitConversions, setUnitConversions] = useState<UnitConversionRule[]>(INITIAL_DEMO_UOM_RULES);
  const [persistedMatches, setPersistedMatches] = useState<ThreeWayMatchResult[] | null>(null);
  const [persistedExceptions, setPersistedExceptions] = useState<ApExceptionRecord[] | null>(null);
  const [exportBatches, setExportBatches] = useState<ExportBatchRecord[]>([]);
  const [dashboardMetrics, setDashboardMetrics] = useState<DashboardMetrics | null>(null);
  const [demoExceptionOverrides, setDemoExceptionOverrides] = useState<
    Map<string, Partial<ApExceptionRecord>>
  >(() => new Map());

  const [selectedDocId, setSelectedDocId] = useState<string | null>('doc-inv-8841');
  const [isIngestOpen, setIsIngestOpen] = useState(false);
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const activeOrg = useMemo(
    () => organizations.find((o) => o.id === activeOrgId) ?? organizations[0],
    [organizations, activeOrgId],
  );

  const isAuthenticated = Boolean(firebaseUser && authToken && !activeOrg?.isDemo);

  const activeExceptions = useMemo(() => {
    if (isAuthenticated && persistedExceptions !== null) {
      return persistedExceptions;
    }
    return buildPreviewExceptions(documents, unitConversions, demoExceptionOverrides);
  }, [isAuthenticated, persistedExceptions, documents, unitConversions, demoExceptionOverrides]);

  const openExceptionsCount = useMemo(
    () =>
      activeExceptions.filter((e) => e.reviewStatus === 'open' || e.reviewStatus === 'in_review')
        .length,
    [activeExceptions],
  );

  const loadOrganizationWorkspace = useCallback(async (orgId: string, token: string) => {
    setIsLoadingWorkspace(true);
    setWorkspaceError(null);
    try {
      const headers = { Authorization: `Bearer ${token}` };
      const [dashRes, docsRes, matchRes, excRes, uomRes, logsRes, batchesRes] = await Promise.all([
        fetch(`/api/orgs/${orgId}/dashboard`, { headers }),
        fetch(`/api/orgs/${orgId}/documents`, { headers }),
        fetch(`/api/orgs/${orgId}/matching`, { headers }),
        fetch(`/api/orgs/${orgId}/exceptions`, { headers }),
        fetch(`/api/orgs/${orgId}/unit-conversions`, { headers }),
        fetch(`/api/orgs/${orgId}/audit-logs`, { headers }),
        fetch(`/api/orgs/${orgId}/exports/batches`, { headers }),
      ]);

      if (!docsRes.ok || !logsRes.ok || !dashRes.ok) {
        throw new Error('Could not load organization workspace from PostgreSQL.');
      }

      const [dashData, docsData, matchData, excData, uomData, logsData, batchesData] =
        await Promise.all([
          dashRes.json(),
          docsRes.json(),
          matchRes.ok ? matchRes.json() : { matchResults: [] },
          excRes.ok ? excRes.json() : { exceptions: [] },
          uomRes.ok ? uomRes.json() : { unitConversions: [] },
          logsRes.json(),
          batchesRes.ok ? batchesRes.json() : { batches: [] },
        ]);

      const loadedDocs = (docsData.documents ?? []) as DocumentRecord[];
      setDashboardMetrics((dashData.metrics ?? null) as DashboardMetrics | null);
      setDocuments(loadedDocs);
      setPersistedMatches((matchData.matchResults ?? []) as ThreeWayMatchResult[]);
      setPersistedExceptions((excData.exceptions ?? []) as ApExceptionRecord[]);
      setUnitConversions((uomData.unitConversions ?? []) as UnitConversionRule[]);
      setAuditLogs((logsData.auditLogs ?? []) as AuditLogRecord[]);
      setExportBatches((batchesData.batches ?? []) as ExportBatchRecord[]);
      setSelectedDocId((prev) =>
        prev && loadedDocs.some((d) => d.id === prev) ? prev : (loadedDocs[0]?.id ?? null),
      );
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to load workspace.');
    } finally {
      setIsLoadingWorkspace(false);
    }
  }, []);

  useEffect(() => {
    let clientAuth;
    try {
      clientAuth = getFirebaseClientAuth().auth;
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Firebase client configuration error.');
      return;
    }

    const unsubscribe = onAuthStateChanged(clientAuth, async (user) => {
      setFirebaseUser(user);
      setAuthError(null);

      if (!user) {
        setAuthToken(null);
        setOrganizations([DEMO_ORGANIZATION]);
        setActiveOrgId(DEMO_ORGANIZATION.id);
        setDocuments(createInitialDemoDocuments());
        setAuditLogs(createInitialDemoAuditLogs());
        setUnitConversions(INITIAL_DEMO_UOM_RULES);
        setPersistedMatches(null);
        setPersistedExceptions(null);
        setExportBatches([]);
        setDashboardMetrics(null);
        setSelectedDocId('doc-inv-8841');
        return;
      }

      try {
        const token = await user.getIdToken();
        setAuthToken(token);
        const res = await fetch('/api/session', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error('Unable to initialize PostgreSQL organization session.');
        const data = await res.json();
        const orgs = (data.organizations ?? []) as OrganizationRecord[];
        if (orgs.length > 0) {
          setOrganizations(orgs);
          setActiveOrgId(orgs[0].id);
          await loadOrganizationWorkspace(orgs[0].id, token);
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Sign-in sync failed.');
      }
    });

    return () => unsubscribe();
  }, [loadOrganizationWorkspace]);

  const handleSignIn = async () => {
    setAuthError(null);
    try {
      const { auth: clientAuth, googleAuthProvider } = getFirebaseClientAuth();
      await signInWithPopup(clientAuth, googleAuthProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google Sign-In was cancelled or failed.');
    }
  };

  const handleSignOut = async () => {
    const { auth: clientAuth } = getFirebaseClientAuth();
    await signOut(clientAuth);
  };

  const handleSwitchOrg = async (orgId: string) => {
    setActiveOrgId(orgId);
    if (firebaseUser && authToken) {
      await loadOrganizationWorkspace(orgId, authToken);
    }
  };

  const handleCreateOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || newOrgName.trim().length < 2) return;
    setWorkspaceError(null);
    try {
      const res = await fetch('/api/organizations', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: newOrgName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not create organization.');
      const created = data as OrganizationRecord;
      setOrganizations((prev) => [...prev, created]);
      setActiveOrgId(created.id);
      setNewOrgName('');
      setIsCreatingOrg(false);
      await loadOrganizationWorkspace(created.id, authToken);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to create organization.');
    }
  };

  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null,
    [documents, selectedDocId],
  );

  const handleOpenDocument = (docId: string) => {
    setSelectedDocId(docId);
    setActiveTab('review');
  };

  const handleDocumentIngested = async (doc: DocumentRecord) => {
    if (isAuthenticated && authToken) {
      await loadOrganizationWorkspace(activeOrgId, authToken);
      setSelectedDocId(doc.id);
      setActiveTab('review');
      return;
    }

    setDocuments((prev) => [doc, ...prev]);
    setAuditLogs((prev) => [
      {
        id: `aud-${Date.now()}`,
        organizationId: activeOrgId,
        actorEmail: doc.uploadedByEmail,
        entityType: 'extraction',
        entityId: doc.id,
        action: 'DOCUMENT_INGESTED_AND_EXTRACTED',
        reason: `Ingested ${doc.originalFilename} (${doc.sha256Hash.slice(0, 12)}) via ${doc.extraction.modelUsed}; human review required.`,
        beforeJson: null,
        afterJson: {
          documentNumber: doc.extraction.documentNumber,
          status: doc.status,
          totalAmount: doc.extraction.totalAmount,
          issues: doc.extraction.issues.length,
        },
        createdAt: new Date().toISOString(),
      },
      ...prev,
    ]);
    setSelectedDocId(doc.id);
    setActiveTab('review');
  };

  const handleSaveAuditedExtraction = async (
    docId: string,
    updatedExtraction: ExtractionRecord,
    reason: string,
  ) => {
    if (isAuthenticated && authToken) {
      const res = await fetch(`/api/orgs/${activeOrgId}/documents/${docId}/extraction`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ extraction: updatedExtraction, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save audited extraction.');
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }

    const beforeDoc = documents.find((d) => d.id === docId);
    if (!beforeDoc) return;

    const validated = validateAndReconcileExtraction(beforeDoc.documentType, updatedExtraction);
    const now = new Date().toISOString();

    setDocuments((prev) =>
      prev.map((d) =>
        d.id === docId
          ? {
              ...d,
              status: validated.recommendedStatus,
              updatedAt: now,
              // Original AI extraction snapshot remains untouched!
              originalSnapshot: d.originalSnapshot ?? structuredClone(d.extraction),
              extraction: validated.extraction,
            }
          : d,
      ),
    );

    setAuditLogs((prev) => [
      {
        id: `aud-${Date.now()}`,
        organizationId: activeOrgId,
        actorEmail: 'demo.reviewer@pacificcoastsupply.com',
        entityType: 'extraction',
        entityId: docId,
        action: 'FINANCIAL_FIELDS_EDITED',
        reason,
        beforeJson: {
          subtotal: beforeDoc.extraction.subtotal,
          totalAmount: beforeDoc.extraction.totalAmount,
          poReference: beforeDoc.extraction.poReference,
          mathVerified: beforeDoc.extraction.mathVerified,
        },
        afterJson: {
          subtotal: validated.extraction.subtotal,
          totalAmount: validated.extraction.totalAmount,
          poReference: validated.extraction.poReference,
          mathVerified: validated.extraction.mathVerified,
        },
        createdAt: now,
      },
      ...prev,
    ]);
  };

  const handleRecordReviewDecision = async (
    docId: string,
    decision: 'verified' | 'exception' | 'rejected',
    notes: string,
  ) => {
    if (isAuthenticated && authToken) {
      const res = await fetch(`/api/orgs/${activeOrgId}/documents/${docId}/review`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision, notes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to record review decision.');
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }

    const beforeDoc = documents.find((d) => d.id === docId);
    if (!beforeDoc) return;
    const now = new Date().toISOString();

    setDocuments((prev) =>
      prev.map((d) =>
        d.id === docId
          ? {
              ...d,
              status: decision,
              updatedAt: now,
              extraction: {
                ...d.extraction,
                reviewedByEmail: 'demo.reviewer@pacificcoastsupply.com',
                reviewedAt: now,
                reviewNotes: notes,
              },
            }
          : d,
      ),
    );

    const actionMap = {
      verified: 'HUMAN_REVIEW_VERIFIED',
      exception: 'HUMAN_FLAGGED_EXCEPTION',
      rejected: 'HUMAN_REVIEW_REJECTED',
    } as const;

    setAuditLogs((prev) => [
      {
        id: `aud-${Date.now()}`,
        organizationId: activeOrgId,
        actorEmail: 'demo.reviewer@pacificcoastsupply.com',
        entityType: 'approval',
        entityId: docId,
        action: actionMap[decision],
        reason: notes,
        beforeJson: { status: beforeDoc.status },
        afterJson: { status: decision, totalAmount: beforeDoc.extraction.totalAmount },
        createdAt: now,
      },
      ...prev,
    ]);
  };

  const handleRunMatching = async (tolerances: ThreeWayToleranceConfig) => {
    if (!isAuthenticated || !authToken) return;
    const res = await fetch(`/api/orgs/${activeOrgId}/matching/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tolerances }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to execute matching.');
    }
    await loadOrganizationWorkspace(activeOrgId, authToken);
  };

  const handleResolveException = async (
    exceptionId: string,
    reviewStatus: ExceptionReviewStatus,
    resolutionNotes: string,
  ) => {
    if (isAuthenticated && authToken) {
      const res = await fetch(`/api/orgs/${activeOrgId}/exceptions/${exceptionId}/resolve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reviewStatus, resolutionNotes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to resolve exception.');
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }

    const now = new Date().toISOString();
    const actorEmail = 'demo.reviewer@pacificcoastsupply.com';
    setDemoExceptionOverrides((prev) => {
      const next = new Map(prev);
      next.set(exceptionId, {
        reviewStatus,
        resolutionNotes,
        resolvedByEmail: actorEmail,
        resolvedAt: now,
        updatedAt: now,
      });
      return next;
    });

    setAuditLogs((prev) => [
      {
        id: `aud-${Date.now()}`,
        organizationId: activeOrgId,
        actorEmail,
        entityType: 'exception',
        entityId: exceptionId,
        action: `EXCEPTION_${reviewStatus.toUpperCase()}`,
        reason: resolutionNotes,
        beforeJson: { reviewStatus: 'open' },
        afterJson: { reviewStatus, resolutionNotes },
        createdAt: now,
      },
      ...prev,
    ]);
  };

  const handleAddUnitConversion = async (rule: {
    sku?: string | null;
    fromUom: string;
    toUom: string;
    multiplier: string;
  }) => {
    if (isAuthenticated && authToken) {
      const res = await fetch(`/api/orgs/${activeOrgId}/unit-conversions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(rule),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add UOM rule.');
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }

    const created: UnitConversionRule = {
      id: `uom-${Date.now()}`,
      organizationId: activeOrgId,
      sku: rule.sku?.toUpperCase() || null,
      fromUom: rule.fromUom.toUpperCase(),
      toUom: rule.toUom.toUpperCase(),
      multiplier: rule.multiplier,
    };
    setUnitConversions((prev) => [created, ...prev]);
  };

  const handleDeleteUnitConversion = async (ruleId: string) => {
    if (isAuthenticated && authToken) {
      await fetch(`/api/orgs/${activeOrgId}/unit-conversions/${ruleId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }
    setUnitConversions((prev) => prev.filter((r) => r.id !== ruleId));
  };

  const handleVendorVerified = (docId: string, record: VendorVerificationRecord) => {
    setDocuments((prev) =>
      prev.map((d) => (d.id === docId ? { ...d, vendorVerification: record } : d)),
    );
    if (!isAuthenticated) {
      setAuditLogs((prev) => [
        {
          id: `aud-${Date.now()}`,
          organizationId: activeOrgId,
          actorEmail: record.verifiedByEmail,
          entityType: 'vendor_verification',
          entityId: docId,
          action: 'VENDOR_VERIFIED_SEARCH',
          reason: `Google Search grounding check performed for ${record.vendorName}`,
          beforeJson: null,
          afterJson: { vendorName: record.vendorName, sources: record.sources.length },
          createdAt: record.verifiedAt,
        },
        ...prev,
      ]);
    }
  };

  const handleExportExecuted = async (format: 'csv' | 'json', documentIds: string[]) => {
    if (isAuthenticated && authToken) {
      await fetch(`/api/orgs/${activeOrgId}/exports/log`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ format, documentIds }),
      });
      await loadOrganizationWorkspace(activeOrgId, authToken);
      return;
    }

    setAuditLogs((prev) => [
      {
        id: `aud-${Date.now()}`,
        organizationId: activeOrgId,
        actorEmail: 'demo.reviewer@pacificcoastsupply.com',
        entityType: 'export',
        entityId: `${format.toUpperCase()}-${Date.now()}`,
        action: 'ACCOUNTING_EXPORT_GENERATED',
        reason: `Exported ${documentIds.length} verified document(s) as ${format.toUpperCase()}`,
        beforeJson: null,
        afterJson: { format, documentIds },
        createdAt: new Date().toISOString(),
      },
      ...prev,
    ]);
  };

  const handleCreateExportBatch = async (
    format: 'csv' | 'json',
    documentIds: string[],
    idempotencyKey: string,
  ): Promise<{ batch: ExportBatchRecord & { payloadText?: string }; replayed: boolean }> => {
    if (!isAuthenticated || !authToken) {
      throw new Error('Authentication required for persisted export batches.');
    }
    const res = await fetch(`/api/orgs/${activeOrgId}/exports/batches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ format, documentIds }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create export batch.');
    await loadOrganizationWorkspace(activeOrgId, authToken);
    return data as { batch: ExportBatchRecord & { payloadText?: string }; replayed: boolean };
  };

  const handleReconcileExportBatch = async (batchId: string, externalSystemRef: string) => {
    if (!isAuthenticated || !authToken) return;
    const res = await fetch(`/api/orgs/${activeOrgId}/exports/batches/${batchId}/reconcile`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'reconciled', externalSystemRef }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to reconcile export batch.');
    await loadOrganizationWorkspace(activeOrgId, authToken);
  };

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
  }> = [
    { id: 'queue', label: 'Document Queue', icon: FileStack, count: documents.length },
    { id: 'review', label: 'Review Workbench', icon: FileCheck2 },
    { id: 'matching', label: 'Three-Way Match', icon: GitCompareArrows },
    { id: 'exceptions', label: 'Exceptions', icon: AlertTriangle, count: openExceptionsCount },
    { id: 'audit', label: 'Audit Trail', icon: History, count: auditLogs.length },
    {
      id: 'export',
      label: 'Accounting Export',
      icon: Download,
      count: documents.filter((d) => d.status === 'verified').length,
    },
  ];

  const breadcrumbLabel: Record<NavTab, string> = {
    queue: 'Document Queue',
    review: selectedDoc?.extraction.documentNumber
      ? `Review Workbench / ${selectedDoc.extraction.documentNumber}`
      : 'Review Workbench',
    matching: 'Three-Way Match',
    exceptions: 'Exception Queue',
    audit: 'Audit Trail',
    export: 'Accounting Export',
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 text-slate-900">
      {/* Sidebar navigation (248px on desktop) */}
      <aside className="w-full lg:w-[248px] shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col justify-between">
        <div>
          <div className="h-14 px-5 flex items-center border-b border-slate-200">
            <span className="text-base font-bold tracking-tight text-slate-900 font-[var(--font-display)] whitespace-nowrap">
              DistributorAP
            </span>
          </div>

          {/* Isolated Organization Selector */}
          <div className="p-4 border-b border-slate-200 space-y-2">
            <div className="flex items-center justify-between">
              <label
                htmlFor="org-selector"
                className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5"
              >
                <Building2 className="w-3.5 h-3.5" />
                Organization
              </label>
              {isAuthenticated && (
                <button
                  type="button"
                  onClick={() => setIsCreatingOrg((v) => !v)}
                  aria-label="Create new isolated organization"
                  className="text-[11px] font-medium text-blue-700 hover:underline inline-flex items-center gap-0.5"
                >
                  <Plus className="w-3 h-3" />
                  New
                </button>
              )}
            </div>

            <select
              id="org-selector"
              value={activeOrgId}
              onChange={(e) => handleSwitchOrg(e.target.value)}
              className="w-full h-8 px-2.5 text-xs font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>

            {activeOrg?.isDemo && (
              <p className="text-[11px] text-slate-500">
                Sample wholesale workspace. Sign in with Google for persistent PostgreSQL isolation.
              </p>
            )}

            {isCreatingOrg && isAuthenticated && (
              <form onSubmit={handleCreateOrg} className="pt-1 flex gap-1.5">
                <input
                  type="text"
                  value={newOrgName}
                  onChange={(e) => setNewOrgName(e.target.value)}
                  placeholder="New distributor org…"
                  aria-label="New organization name"
                  className="flex-1 min-w-0 h-8 px-2 text-xs bg-white border border-slate-300 rounded-md"
                />
                <button
                  type="submit"
                  className="px-2.5 h-8 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  Add
                </button>
              </form>
            )}
          </div>

          {/* Primary Navigation */}
          <nav aria-label="Primary workspace navigation" className="p-3 space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {typeof item.count === 'number' && (
                    <span
                      className={`font-mono tabular-nums text-[11px] ${
                        active
                          ? 'text-slate-300'
                          : item.id === 'exceptions' && item.count > 0
                            ? 'text-red-700 font-semibold'
                            : 'text-slate-400'
                      }`}
                    >
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Account footer */}
        <div className="p-4 border-t border-slate-200">
          {firebaseUser ? (
            <div className="space-y-2">
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-900 truncate">
                  {firebaseUser.displayName ?? 'Signed-In Reviewer'}
                </p>
                <p className="text-[11px] text-slate-500 truncate">{firebaseUser.email}</p>
              </div>
              <button
                type="button"
                onClick={handleSignOut}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
                Sign Out
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleSignIn}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" />
              Sign in with Google
            </button>
          )}
          {authError && (
            <p role="alert" className="mt-2 text-[11px] text-red-700">
              {authError}
            </p>
          )}
        </div>
      </aside>

      {/* Main viewport */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-6 bg-white border-b border-slate-200 flex items-center justify-between gap-6">
          <div className="min-w-0 flex items-center gap-2 text-xs text-slate-500 truncate">
            <span className="font-medium text-slate-900 truncate">{activeOrg?.name}</span>
            <span aria-hidden="true">/</span>
            <span className="truncate">{breadcrumbLabel[activeTab]}</span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setIsIngestOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <FileUp className="w-3.5 h-3.5" />
              Ingest Document
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1440px] w-full mx-auto">
          {workspaceError && (
            <div
              role="alert"
              className="mb-4 p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
            >
              {workspaceError}
            </div>
          )}

          {isLoadingWorkspace ? (
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
              <div className="h-5 w-48 bg-slate-100 rounded animate-pulse" />
              <div className="h-10 w-full bg-slate-100 rounded animate-pulse" />
              <div className="h-10 w-full bg-slate-100 rounded animate-pulse" />
              <div className="h-10 w-full bg-slate-100 rounded animate-pulse" />
            </div>
          ) : activeTab === 'queue' ? (
            <DocumentQueueView
              documents={documents}
              dashboardMetrics={isAuthenticated ? dashboardMetrics : null}
              openExceptionsCount={openExceptionsCount}
              onSelectDocument={handleOpenDocument}
              onOpenIngestModal={() => setIsIngestOpen(true)}
              onOpenExceptions={() => setActiveTab('exceptions')}
            />
          ) : activeTab === 'review' ? (
            selectedDoc ? (
              <ReviewWorkbenchView
                document={selectedDoc}
                allDocuments={documents}
                authToken={authToken}
                isAuthenticated={isAuthenticated}
                organizationId={activeOrgId}
                onSelectDocument={setSelectedDocId}
                onBackToQueue={() => setActiveTab('queue')}
                onSaveAuditedExtraction={handleSaveAuditedExtraction}
                onRecordReviewDecision={handleRecordReviewDecision}
                onVendorVerified={handleVendorVerified}
              />
            ) : (
              <div className="bg-white border border-slate-200 rounded-lg py-14 px-6 text-center">
                <p className="text-sm font-semibold text-slate-900">No document selected</p>
                <p className="mt-1 text-xs text-slate-500">
                  Ingest a supplier invoice, purchase order, or goods receipt to open it in the Review Workbench.
                </p>
                <button
                  type="button"
                  onClick={() => setIsIngestOpen(true)}
                  className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  <FileUp className="w-3.5 h-3.5" />
                  Ingest First Document
                </button>
              </div>
            )
          ) : activeTab === 'matching' ? (
            <ThreeWayMatchView
              documents={documents}
              persistedResults={persistedMatches}
              unitConversions={unitConversions}
              isAuthenticated={isAuthenticated}
              onOpenDocument={handleOpenDocument}
              onRunMatching={handleRunMatching}
              onAddUnitConversion={handleAddUnitConversion}
              onDeleteUnitConversion={handleDeleteUnitConversion}
            />
          ) : activeTab === 'exceptions' ? (
            <ExceptionDashboardView
              exceptions={activeExceptions}
              onOpenDocument={handleOpenDocument}
              onResolveException={handleResolveException}
            />
          ) : activeTab === 'audit' ? (
            <AuditTrailView logs={auditLogs} />
          ) : (
            <AccountingExportView
              documents={documents}
              exportBatches={exportBatches}
              isAuthenticated={isAuthenticated}
              onExportExecuted={handleExportExecuted}
              onCreateExportBatch={isAuthenticated ? handleCreateExportBatch : undefined}
              onReconcileExportBatch={isAuthenticated ? handleReconcileExportBatch : undefined}
            />
          )}
        </main>
      </div>

      <IngestDocumentModal
        isOpen={isIngestOpen}
        organizationId={activeOrgId}
        organizationName={activeOrg?.name ?? 'Workspace'}
        isAuthenticated={isAuthenticated}
        authToken={authToken}
        onClose={() => setIsIngestOpen(false)}
        onDocumentIngested={handleDocumentIngested}
      />
    </div>
  );
}
