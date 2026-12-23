import { useCallback, useEffect, useRef, useState } from 'react';
import { FOCUSABLE_SELECTOR, lockScroll, unlockScroll } from './scrollLock';

interface DialogOptions {
  open: boolean;
  onClose: () => void;
  closeDisabled: boolean;
  /** Matches the CSS exit animation. */
  closeDuration: number;
  /** Return false to keep the dialog open when the user asks to close it. */
  confirmClose?: () => boolean | Promise<boolean>;
  preventFocusScroll?: boolean;
}

/** Open/close animation, scroll lock, focus trap and focus return, shared by Modal and Sheet. */
export function useDialog({
  open,
  onClose,
  closeDisabled,
  closeDuration,
  confirmClose,
  preventFocusScroll,
}: DialogOptions) {
  const [isVisible, setIsVisible] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  const getFocusableElements = useCallback(
    () =>
      Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []).filter(
        (element) => !element.hasAttribute('disabled') && element.tabIndex !== -1
      ),
    []
  );

  const startClose = useCallback(
    (notifyParent: boolean) => {
      if (closeTimerRef.current !== null) return;
      setIsClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        setIsVisible(false);
        setIsClosing(false);
        closeTimerRef.current = null;
        if (notifyParent) onClose();
      }, closeDuration);
    },
    [closeDuration, onClose]
  );

  useEffect(() => {
    let cancelled = false;
    if (open) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      queueMicrotask(() => {
        if (cancelled) return;
        setIsVisible(true);
        setIsClosing(false);
      });
    } else if (isVisible) {
      queueMicrotask(() => {
        if (!cancelled) startClose(false);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [open, isVisible, startClose]);

  const handleClose = useCallback(async () => {
    if (confirmClose) {
      try {
        if ((await confirmClose()) === false) return;
      } catch {
        return;
      }
    }
    startClose(true);
  }, [confirmClose, startClose]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    },
    []
  );

  const isMounted = open || isVisible;

  useEffect(() => {
    if (!isMounted) return;
    lockScroll();
    return () => unlockScroll();
  }, [isMounted]);

  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => {
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
      const target = getFocusableElements()[0] ?? closeButtonRef.current ?? dialogRef.current;
      target?.focus({ preventScroll: preventFocusScroll });
    }, 0);
    return () => window.clearTimeout(focusTimer);
  }, [getFocusableElements, open, preventFocusScroll]);

  useEffect(() => {
    if (isMounted) return;
    previouslyFocusedRef.current?.focus();
    previouslyFocusedRef.current = null;
  }, [isMounted]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (closeDisabled) return;
        event.preventDefault();
        void handleClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = getFocusableElements();
      const active = document.activeElement;
      const [from, to] = event.shiftKey
        ? [focusable[0], focusable[focusable.length - 1]]
        : [focusable[focusable.length - 1], focusable[0]];
      if (!to) {
        event.preventDefault();
        dialogRef.current?.focus();
      } else if (active === from || (event.shiftKey && active === dialogRef.current)) {
        event.preventDefault();
        to.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [closeDisabled, getFocusableElements, handleClose, open]);

  return { isMounted, isClosing, dialogRef, bodyRef, closeButtonRef, handleClose };
}
