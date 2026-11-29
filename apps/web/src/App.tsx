import { Link, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { AppShell } from './app/AppShell';
import { AuditPage } from './admin/AuditPage';
import { SettingsPage } from './admin/SettingsPage';
import { SignInPage } from './auth/SignInPage';
import { useAuth } from './auth/useAuth';
import { MyReportPage, MyReportsPage } from './student/MyReports';
import { CohortPage } from './cohorts/CohortPage';
import { CohortsPage } from './cohorts/CohortsPage';
import { IntegrationsPage } from './cohorts/IntegrationsPage';
import { EvaluationPage } from './evaluations/EvaluationPage';
import { EvaluationsPage } from './evaluations/EvaluationsPage';
import { NewEvaluationPage } from './evaluations/NewEvaluationPage';
import { SharedReportPage } from './report/SharedReportPage';
import { EvaluatorScore } from './score/EvaluatorScore';
import './score/score.css';
import { buttonClass } from './ui/Button';
import { EvaluatorViva } from './viva/EvaluatorViva';
import { StudentViva } from './viva/StudentViva';
import './viva/viva.css';

function BackToEvaluation({ id }: { id: string }) {
  return (
    <Link to={`/evaluations/${id}`} className="text-[13px] text-fg-3 hover:text-fg">
      Back to evaluation
    </Link>
  );
}

function ScoreRoute() {
  const { id = '' } = useParams();
  return (
    <div className="legacy-page">
      <BackToEvaluation id={id} />
      <EvaluatorScore key={id} id={id} />
    </div>
  );
}

function VivaRoute() {
  const { id = '' } = useParams();
  return (
    <div className="legacy-page">
      <BackToEvaluation id={id} />
      <EvaluatorViva key={id} id={id} />
    </div>
  );
}

function StudentVivaRoute() {
  const { token = '' } = useParams();
  return (
    <div className="legacy-page min-h-screen">
      <StudentViva key={token} token={token} />
    </div>
  );
}

/** Students start at their reports; staff at the evaluations list. */
function HomeRedirect() {
  const me = useAuth();
  return <Navigate to={me.data?.role === 'student' ? '/my-reports' : '/evaluations'} replace />;
}

function NotFound() {
  return (
    <div className="mx-auto grid max-w-xl gap-4 py-16">
      <h1 className="text-3xl font-medium">Page not found</h1>
      <p className="text-fg-2">This address doesn&apos;t match anything in CodeLens.</p>
      <div>
        <Link to="/evaluations" className={buttonClass('primary')}>
          Go to evaluations
        </Link>
      </div>
    </div>
  );
}

export function App() {
  return (
    <Routes>
      {/* The student's page has no evaluator navigation. */}
      <Route path="/viva/:token" element={<StudentVivaRoute />} />
      <Route path="/shared/:token" element={<SharedReportPage />} />
      <Route path="/sign-in" element={<SignInPage />} />
      <Route element={<AppShell />}>
        <Route index element={<HomeRedirect />} />
        <Route path="/my-reports" element={<MyReportsPage />} />
        <Route path="/my-reports/:id" element={<MyReportPage />} />
        <Route path="/evaluations" element={<EvaluationsPage />} />
        <Route path="/evaluations/new" element={<NewEvaluationPage />} />
        <Route path="/evaluations/:id" element={<EvaluationPage />} />
        <Route path="/evaluations/:id/score" element={<ScoreRoute />} />
        <Route path="/evaluations/:id/viva" element={<VivaRoute />} />
        <Route path="/cohorts" element={<CohortsPage />} />
        <Route path="/cohorts/:id" element={<CohortPage />} />
        <Route path="/integrations" element={<IntegrationsPage />} />
        <Route path="/audit" element={<AuditPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
