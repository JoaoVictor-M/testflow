import { useId } from 'react';

// Rótulo, campo e dica ligados entre si.
const Field = ({ label, hint, ...input }) => {
    const id = useId();
    const hintId = useId();
    return (
        <div>
            <label htmlFor={id} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label}</label>
            <input id={id} aria-describedby={hint ? hintId : undefined} className="input-style py-2.5 text-sm read-only:opacity-70" {...input} />
            {hint && <p id={hintId} className="mt-1 text-xs text-gray-600 dark:text-gray-400">{hint}</p>}
        </div>
    );
};

export default Field;
