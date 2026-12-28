import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Pagination from './Pagination/Pagination';
import RatingScale from './RatingComponents/RatingScale/RatingScale';
import RatingYesNo from './RatingComponents/RatingYesNo/RatingYesNo';
import ResultCard from './ResultCard';
import Modal from './Modal/Modal';
import CharacterSearchInput from './CharacterSearchInput/CharacterSearchInput';
import BarChart from './Barchart/BarChart';

describe('Pagination', () => {
  it('renders all pages without ellipses when totalPages <= 5 and handles clicks', () => {
    const onPageChange = vi.fn();
    render(<Pagination currentPage={1} totalPages={4} onPageChange={onPageChange} />);

    expect(screen.queryByText('...')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it('shows ellipses for large page counts', () => {
    render(<Pagination currentPage={5} totalPages={12} onPageChange={vi.fn()} />);
    expect(screen.getAllByText('...')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '5' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('RatingScale and RatingYesNo', () => {
  it('selects and toggles rating values', () => {
    const onChange = vi.fn();
    const { rerender } = render(<RatingScale value={0} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '4 out of 5' }));
    expect(onChange).toHaveBeenCalledWith(4);

    rerender(<RatingScale value={4} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '4 out of 5' }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('supports roving tabindex and ARIA radiogroup keyboard navigation', () => {
    function ControlledRating() {
      const [val, setVal] = useState(2);
      return <RatingScale value={val} onChange={(next) => setVal(next ?? 0)} />;
    }
    render(<ControlledRating />);

    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1', '-1']);

    radios[1].focus();
    fireEvent.keyDown(radios[1], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(radios[2]);
    expect(radios[2]).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(radios[2], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(radios[3]);
    expect(radios[3]).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(radios[3], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(radios[2]);
    expect(radios[2]).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(radios[2], { key: 'End' });
    expect(document.activeElement).toBe(radios[4]);
    expect(radios[4]).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(radios[4], { key: 'Home' });
    expect(document.activeElement).toBe(radios[0]);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(radios[0], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(radios[4]);
    expect(radios[4]).toHaveAttribute('aria-checked', 'true');

    // Space and Enter check the focused radio without toggling it off
    fireEvent.keyDown(radios[4], { key: ' ' });
    expect(radios[4]).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(radios[4], { key: 'Enter' });
    expect(radios[4]).toHaveAttribute('aria-checked', 'true');
  });

  it('renders Yes/No radio options and fires onChange', () => {
    const onChange = vi.fn();
    render(<RatingYesNo question="Play again?" value="" onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
    expect(onChange).toHaveBeenCalledWith('yes');
  });
});

describe('ResultCard', () => {
  it('renders a link to the character detail page with rating info', () => {
    const player = {
      id: '31688528',
      characterName: 'Cloud Strife',
      serverName: 'Faerie',
      rating: 4.5,
      reviewCount: 12,
    };
    render(
      <MemoryRouter>
        <ResultCard player={player} />
      </MemoryRouter>
    );

    const link = screen.getByRole('link', { name: /Cloud Strife/i });
    expect(link).toHaveAttribute('href', '/detailpage/31688528');
    expect(screen.getByRole('heading', { level: 2, name: 'Cloud Strife' })).toBeInTheDocument();
    expect(screen.getByText('4.5')).toBeInTheDocument();
    expect(screen.getByText('(12)')).toBeInTheDocument();
  });
});

describe('Modal', () => {
  it('closes on Escape key when not disabled', () => {
    const onClose = vi.fn();
    render(
      <Modal titleId="m-title" title="Confirm" onClose={onClose}>
        <p>Body</p>
      </Modal>
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab and Shift+Tab focus within the modal and restores focus on close', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open Modal';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { unmount } = render(
      <Modal titleId="trap-title" title="Focus Trap" onClose={vi.fn()}>
        <button type="button">Cancel</button>
        <button type="button">Confirm</button>
      </Modal>
    );

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    const confirmBtn = screen.getByRole('button', { name: 'Confirm' });
    expect(document.activeElement).toBe(cancelBtn);

    // Shift+Tab from first button wraps to last button
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);

    // Tab from last button wraps back to first button
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(cancelBtn);

    // Closing restores focus to triggering button
    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('focuses fallback heading when triggering element was removed from DOM', () => {
    const main = document.createElement('main');
    const heading = document.createElement('h1');
    heading.textContent = 'My Profile';
    const trigger = document.createElement('button');
    trigger.textContent = 'Delete Row';
    main.appendChild(heading);
    main.appendChild(trigger);
    document.body.appendChild(main);
    trigger.focus();

    const { unmount } = render(
      <Modal titleId="del-title" title="Delete" onClose={vi.fn()}>
        <button type="button">Yes</button>
      </Modal>
    );

    // Simulate deleting the row before the modal closes
    trigger.remove();
    unmount();
    expect(document.activeElement).toBe(heading);
    main.remove();
  });
});

describe('CharacterSearchInput', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads stored suggestions and selects one via keyboard', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          { id: '31688528', name: 'Shin Sakura', server: 'Faerie (Aether)', portrait: '' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const onSubmit = vi.fn();
    const onSelectSuggestion = vi.fn();
    render(
      <CharacterSearchInput
        value="Shin"
        onChange={vi.fn()}
        world="Faerie"
        onSubmit={onSubmit}
        onSelectSuggestion={onSelectSuggestion}
      />
    );

    const input = screen.getByRole('combobox');
    fireEvent.focus(input);

    const option = await waitFor(() => screen.getByRole('option', { name: /Shin Sakura/i }));
    expect(option).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onSelectSuggestion).toHaveBeenCalledWith({
      id: '31688528',
      name: 'Shin Sakura',
      server: 'Faerie (Aether)',
      portrait: '',
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not refetch on blur/focus and closes dropdown on blur', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify([{ id: '1', name: 'Shin Sakura', server: 'Faerie', portrait: '' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    render(
      <CharacterSearchInput
        value="Shin"
        onChange={vi.fn()}
        world=""
        onSubmit={vi.fn()}
        onSelectSuggestion={vi.fn()}
      />
    );

    const input = screen.getByRole('combobox');
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByRole('option')).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.blur(input);
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    fireEvent.focus(input);
    expect(screen.getByRole('option')).toBeInTheDocument();

    // Still only 1 suggest request even after blur + refocus
    await new Promise((r) => setTimeout(r, 250));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('cancels pending suggestion debounce on Enter so the dropdown does not reopen', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify([{ id: '9', name: 'Tifa Lockhart', server: 'Cactuar', portrait: '' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const onSubmit = vi.fn();
    render(
      <CharacterSearchInput
        value="Tifa"
        onChange={vi.fn()}
        world="Cactuar"
        onSubmit={onSubmit}
        onSelectSuggestion={vi.fn()}
      />
    );

    const input = screen.getByRole('combobox');
    expect(input).toHaveAttribute('maxlength', '40');
    fireEvent.focus(input);
    // Submit immediately before the 200ms debounce timer fires
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 260));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });

  it('does not reopen stale prior-query suggestions after fast Enter and refocus', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([{ id: '11', name: 'Yuna Braska', server: 'Faerie', portrait: '' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const onSubmit = vi.fn();
    const { rerender } = render(
      <CharacterSearchInput
        value="Yuna"
        onChange={vi.fn()}
        world="Faerie"
        onSubmit={onSubmit}
        onSelectSuggestion={vi.fn()}
      />
    );

    const input = screen.getByRole('combobox');
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByRole('option', { name: /Yuna/i })).toBeInTheDocument());

    // User types a new query and immediately hits Enter before the debounce fires
    rerender(
      <CharacterSearchInput
        value="Auron"
        onChange={vi.fn()}
        world="Faerie"
        onSubmit={onSubmit}
        onSelectSuggestion={vi.fn()}
      />
    );
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    fireEvent.blur(input);
    fireEvent.focus(input);
    expect(screen.queryByRole('option', { name: /Yuna/i })).not.toBeInTheDocument();
  });

  it('selects an exact stored full-name match on Enter when a specific world is chosen', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          { id: '8165427', name: 'Shin Sakura', server: 'Faerie (Aether)', portrait: '' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const onSubmit = vi.fn();
    const onSelectSuggestion = vi.fn();
    render(
      <CharacterSearchInput
        value="Shin Sakura"
        onChange={vi.fn()}
        world="Faerie"
        onSubmit={onSubmit}
        onSelectSuggestion={onSelectSuggestion}
      />
    );

    const input = screen.getByRole('combobox');
    fireEvent.focus(input);
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Shin Sakura/i })).toBeInTheDocument()
    );

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelectSuggestion).toHaveBeenCalledWith({
      id: '8165427',
      name: 'Shin Sakura',
      server: 'Faerie (Aether)',
      portrait: '',
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('disables input and skips suggestion fetches when disabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <CharacterSearchInput
        value="Shin"
        onChange={vi.fn()}
        world=""
        disabled
        placeholder="Select a world first..."
        onSubmit={vi.fn()}
        onSelectSuggestion={vi.fn()}
      />
    );

    const input = screen.getByRole('combobox');
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute('placeholder', 'Select a world first...');
    await new Promise((r) => setTimeout(r, 250));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('BarChart', () => {
  it('renders accessible rating distribution rows for all 5 buckets', () => {
    render(<BarChart ratings={[4, 2, 1, 0, 1]} />);
    expect(screen.getByRole('list', { name: 'Rating distribution' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Awesome 5: 4 reviews' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Good 3: 1 review' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'OK 2: 0 reviews' })).toBeInTheDocument();
  });
});
