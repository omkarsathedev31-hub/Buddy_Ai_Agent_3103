import React from 'react';
import { AdminDashboard } from './components/AdminDashboard.tsx';
import { AuthOnboarding } from './components/AuthOnboarding.tsx';
import { BrandMark } from './components/BrandMark.tsx';
import { CaregiverDashboard } from './components/CaregiverDashboard.tsx';
import { SeniorDashboard } from './components/SeniorDashboard.tsx';
import { AppProvider, useApp } from './contexts/AppContext.tsx';

interface ErrorBoundaryState {
  hasError: boolean;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    console.error('[Buddy Elder AI UI Error]', error.name);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#FAF8F5] dark:bg-slate-950 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-8 text-center shadow-sm space-y-4">
            <div className="flex justify-center">
              <BrandMark className="w-12 h-12" />
            </div>
            <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-slate-100">
              Something went wrong
            </h1>
            <p className="text-base text-slate-600 dark:text-slate-300">
              Your account and conversations are safe. Please try again or reload the page.
            </p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center pt-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false })}
                className="px-5 py-3 rounded-2xl bg-teal-700 hover:bg-teal-800 text-white font-semibold"
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-5 py-3 rounded-2xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                Reload Page
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function RootRouter() {
  const { user, loading } = useApp();

  if (loading) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] dark:bg-slate-950 flex flex-col items-center justify-center gap-3">
        <BrandMark className="w-12 h-12" />
        <p className="font-display text-lg font-semibold text-slate-700 dark:text-slate-300">
          Loading Buddy Elder AI...
        </p>
      </div>
    );
  }

  if (!user) {
    return <AuthOnboarding />;
  }

  if (user.role === 'admin') {
    return <AdminDashboard />;
  }

  if (user.role === 'caregiver') {
    return <CaregiverDashboard />;
  }

  return <SeniorDashboard />;
}

export default function App() {
  return (
    <AppErrorBoundary>
      <AppProvider>
        <RootRouter />
      </AppProvider>
    </AppErrorBoundary>
  );
}
