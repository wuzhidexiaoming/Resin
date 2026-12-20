import { type ColumnDef, flexRender, getCoreRowModel, type TableMeta, useReactTable } from "@tanstack/react-table";
import { useI18n } from "../../i18n";

type DataTableProps<T> = {
    data: T[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    columns: ColumnDef<T, any>[];
    meta?: TableMeta<T>;
    onRowClick?: (row: T) => void;
    selectedRowId?: string;
    getRowId?: (row: T) => string;
    getHeaderAriaSort?: (columnId: string) => "ascending" | "descending" | undefined;
    className?: string;
    wrapClassName?: string;
    ariaLabel?: string;
};

export function DataTable<T>({
    data,
    columns,
    meta,
    onRowClick,
    selectedRowId,
    getRowId,
    getHeaderAriaSort,
    className,
    wrapClassName,
    ariaLabel,
}: DataTableProps<T>) {
    const { t } = useI18n();
    // TanStack Table returns mutable table helpers; React Compiler intentionally skips memoizing here.
    // eslint-disable-next-line react-hooks/incompatible-library
    const table = useReactTable({
        data,
        columns,
        meta,
        getCoreRowModel: getCoreRowModel(),
        getRowId,
    });

    return (
        <div
            className={`data-table-wrap ${wrapClassName ?? ""}`}
            tabIndex={0}
            role="region"
            aria-label={ariaLabel ?? t("数据表格")}
        >
            <table className={`data-table ${className ?? ""}`}>
                <thead>
                    {table.getHeaderGroups().map((headerGroup) => (
                        <tr key={headerGroup.id}>
                            {headerGroup.headers.map((header) => (
                                <th key={header.id} scope="col" aria-sort={getHeaderAriaSort?.(header.column.id)}>
                                    {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                                </th>
                            ))}
                        </tr>
                    ))}
                </thead>
                <tbody>
                    {table.getRowModel().rows.map((row) => {
                        const isSelected = selectedRowId != null && row.id === selectedRowId;
                        return (
                            <tr
                                key={row.id}
                                className={isSelected ? "data-table-row-selected" : onRowClick ? "clickable-row" : undefined}
                                onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                            >
                                {row.getVisibleCells().map((cell) => (
                                    <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                                ))}
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}
