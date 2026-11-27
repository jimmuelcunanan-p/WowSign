import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FileWarning } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export interface PreviewField {
  id: string;
  type: 'signature' | 'initials' | 'date' | 'text' | 'checkbox';
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  required: boolean;
}

export default function PdfPreview({ url, fields = [], values = {}, onValue, signaturePreview = '', onPageClick, onFieldClick, onPageCount, readOnlyFields = false }: { url: string; fields?: PreviewField[]; values?: Record<string, string>; onValue?: (fieldId: string, value: string) => void; signaturePreview?: string; onPageClick?: (page: number, x: number, y: number) => void; onFieldClick?: (fieldId: string) => void; onPageCount?: (count:number)=>void; readOnlyFields?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setDocument(null);
    onPageCount?.(0);
    let destroyTask: (() => void) | undefined;
    void import('pdfjs-dist').then(({ getDocument, GlobalWorkerOptions }) => {
      if (!active) return;
      GlobalWorkerOptions.workerSrc = workerUrl;
      const task = getDocument({ url });
      destroyTask = () => { void task.destroy(); };
      return task.promise.then(pdf => {
        if (active) { setDocument(pdf); setPage(1); onPageCount?.(pdf.numPages); setLoading(false); }
        else void task.destroy();
      });
    }).catch(() => { if (active) { setError('This PDF could not be opened.'); setLoading(false); } });
    return () => { active = false; destroyTask?.(); };
  }, [url,onPageCount]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!document || !canvas) return;
    let cancelRender: (() => void) | undefined;
    let active = true;
    document.getPage(page).then(pdfPage => {
      if (!active) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(1.35, 760 / base.width);
      const viewport = pdfPage.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const context = canvas.getContext('2d');
      if (!context) { setError('Canvas preview is unavailable in this browser.'); return; }
      const renderTask = pdfPage.render({ canvas, canvasContext: context, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
      cancelRender = () => renderTask.cancel();
      return renderTask.promise;
    }).catch(() => { if (active) setError('This PDF page could not be rendered.'); });
    return () => { active = false; cancelRender?.(); };
  }, [document, page]);

  return <div className="pdf-preview">
    {loading && <p className="muted">Loading secure PDF preview…</p>}
    {error && <div className="pdf-error"><FileWarning size={18}/>{error}</div>}
    <div className="pdf-page-shell" onClick={event=>{if(!onPageClick||(event.target as HTMLElement).closest('.pdf-field'))return;const rect=event.currentTarget.getBoundingClientRect();onPageClick(page,Math.max(0,Math.min(.999,(event.clientX-rect.left)/rect.width)),Math.max(0,Math.min(.999,(event.clientY-rect.top)/rect.height)));}}><canvas ref={canvasRef} aria-label={`PDF page ${page}`} />{fields.filter(field => field.page === page).map(field => <div className={`pdf-field pdf-field-${field.type}`} key={field.id} onClick={()=>onFieldClick?.(field.id)} style={{ left: `${field.x * 100}%`, top: `${field.y * 100}%`, width: `${field.width * 100}%`, height: `${field.height * 100}%` }}>
      {readOnlyFields ? <span>{field.label || `${field.type} · ${field.required?'required':'optional'}`}</span> : field.type === 'signature' ? signaturePreview ? <img src={signaturePreview} alt="Signature preview"/> : <span>{field.label || (field.required ? 'Signature required' : 'Optional signature')}</span> : field.type === 'checkbox' ? <label><input type="checkbox" checked={values[field.id] === 'true'} onChange={event=>onValue?.(field.id,event.target.checked?'true':'false')}/>{field.label}</label> : <input type={field.type==='date'?'date':'text'} required={field.required} maxLength={field.type==='initials'?12:300} aria-label={field.label || field.type} placeholder={field.label || field.type} value={values[field.id] ?? ''} onChange={event=>onValue?.(field.id,event.target.value)}/>}</div>)}</div>
    {document && !error && <div className="pdf-controls"><button className="button button-outline" disabled={page <= 1} onClick={() => setPage(value => value - 1)} aria-label="Previous PDF page"><ChevronLeft size={17}/></button><span>Page {page} of {document.numPages}</span><button className="button button-outline" disabled={page >= document.numPages} onClick={() => setPage(value => value + 1)} aria-label="Next PDF page"><ChevronRight size={17}/></button></div>}
  </div>;
}
