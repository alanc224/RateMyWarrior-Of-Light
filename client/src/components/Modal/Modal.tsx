import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getVisibleFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true'
  );
}

interface ModalProps {
  titleId: string;
  title: string;
  onClose: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
}

export default function Modal({
  titleId,
  title,
  onClose,
  closeDisabled = false,
  children,
}: ModalProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const closeDisabledRef = useRef(closeDisabled);
  const mouseDownOnOverlayRef = useRef(false);

  onCloseRef.current = onClose;
  closeDisabledRef.current = closeDisabled;

  // Move focus into the modal, lock background scroll, and restore both on unmount
  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const card = cardRef.current;
    if (card) {
      const focusable = getVisibleFocusable(card);
      (focusable[0] ?? card).focus();
    }

    return () => {
      document.body.style.overflow = prevOverflow;
      if (
        previouslyFocused &&
        previouslyFocused !== document.body &&
        document.contains(previouslyFocused)
      ) {
        previouslyFocused.focus();
      } else {
        const fallback =
          document.querySelector<HTMLElement>('h1') ?? document.querySelector<HTMLElement>('main');
        if (fallback) {
          if (!fallback.hasAttribute('tabindex')) {
            fallback.setAttribute('tabindex', '-1');
          }
          fallback.focus();
        }
      }
    };
  }, []);

  // Stable keydown listener for Escape dismissal and Tab/Shift+Tab focus trapping
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !closeDisabledRef.current) {
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab' || !cardRef.current) return;

      const focusable = getVisibleFocusable(cardRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        cardRef.current.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !cardRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !cardRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Dismiss when clicking the dimmed backdrop (mouse-down and click both outside the dialog card)
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;

    const handleMouseDown = (event: MouseEvent) => {
      mouseDownOnOverlayRef.current = event.target === overlay;
    };
    const handleClick = (event: MouseEvent) => {
      if (mouseDownOnOverlayRef.current && event.target === overlay && !closeDisabledRef.current) {
        onCloseRef.current();
      }
      mouseDownOnOverlayRef.current = false;
    };

    overlay.addEventListener('mousedown', handleMouseDown);
    overlay.addEventListener('click', handleClick);
    return () => {
      overlay.removeEventListener('mousedown', handleMouseDown);
      overlay.removeEventListener('click', handleClick);
    };
  }, []);

  return (
    <div ref={overlayRef} className="modal-overlay">
      <div
        className="modal-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h3 id={titleId}>{title}</h3>
        {children}
      </div>
    </div>
  );
}
