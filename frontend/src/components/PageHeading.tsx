import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';

const APP = 'RentFlo';

// A portal page's heading, which also names the browser tab and takes the focus when the page is
// opened from another one. In a single-page app a click on a link loads no document, so without
// this a screen reader says nothing, and the next Tab starts from wherever the link was.
//
// Render it from the start, with a general text while the page's data loads: then it's announced
// at once and the focus doesn't jump later, away from what somebody has begun to do.
export function PageHeading({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const opened = useLocation().key !== 'default'; // 'default': the address the tab started with

  useEffect(() => {
    document.title = `${children} · ${APP}`;
    return () => {
      document.title = APP;
    };
  }, [children]);

  useEffect(() => {
    if (opened) {
      ref.current?.focus();
    }
    // Once, when the page opens: not when a filter changes its address.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    // -1: focusable by us, not one more stop for Tab.
    <h1 ref={ref} tabIndex={-1} className="text-xl font-semibold outline-none">
      {children}
    </h1>
  );
}
