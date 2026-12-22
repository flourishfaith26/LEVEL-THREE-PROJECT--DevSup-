import React, { Component } from 'react';
import { attemptChunkReload, isChunkLoadError } from '../utils/lazyWithRetry.js';

class ErrorBoundary extends Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null, isChunkError: false };
    }

    static getDerivedStateFromError(error) {
        return {
            hasError: true,
            error,
            isChunkError: isChunkLoadError(error)
        };
    }

    componentDidCatch(error, errorInfo) {
        console.error('ErrorBoundary caught error:', error, errorInfo);
        if (isChunkLoadError(error)) {
            attemptChunkReload('error-boundary');
        }
    }

    handleRetry = () => {
        if (this.state.isChunkError) {
            window.location.reload();
            return;
        }
        this.setState({ hasError: false, error: null, isChunkError: false });
    };

    render() {
        if (this.state.hasError) {
            return this.props.fallback || (
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px', color: 'var(--colors-textMuted)', textAlign: 'center' }}>
                    <p style={{ marginBottom: '8px', fontSize: '0.95rem', color: 'var(--colors-textMain)' }}>
                        {this.state.isChunkError
                            ? 'A new version of DevSup is available.'
                            : 'Something went wrong loading this section.'}
                    </p>
                    <p style={{ marginBottom: '14px', fontSize: '0.82rem', color: 'var(--colors-textMuted)', maxWidth: '460px', wordBreak: 'break-word', fontFamily: this.state.isChunkError ? 'inherit' : 'monospace' }}>
                        {this.state.isChunkError
                            ? 'Please reload to get the latest updates.'
                            : (this.state.error?.message || '')}
                    </p>
                    <button
                        type="button"
                        onClick={this.handleRetry}
                        style={{
                            padding: '8px 18px',
                            backgroundColor: 'var(--colors-accent, #00a884)',
                            color: '#111b21',
                            border: 'none',
                            borderRadius: '8px',
                            fontWeight: 600,
                            cursor: 'pointer'
                        }}
                    >
                        {this.state.isChunkError ? 'Reload App' : 'Try again'}
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

export default ErrorBoundary;
